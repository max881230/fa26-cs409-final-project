import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { SESSION, tokenHash } from "../auth.js";
import { withTransaction } from "../db.js";
import { SCOPES, tokenCipher } from "../google_providers.js";
import { INBOX, fixtureModel } from "../recruiting_email_harness.js";
import { addApplication } from "../workspace.js";
import { startWorkspace } from "./workspace-fixture.js";

const googleConfig = {
  googleClientId: "fixture-client",
  googleClientSecret: "fixture-secret",
  oauthSessionSecret: "fixture-cookie-secret",
  recruitingProvider: "lumen",
  lumenApiKey: "fixture-lumen-key",
};

test("Google sign-in, Gmail, and Calendar require their own verified OpenID nonce", async (t) => {
  const { request, pool, settings } = await startWorkspace(t, {
    ...googleConfig,
    pilotEmails: ["Pilot@Example.com"],
  });
  const issuer = "https://accounts.google.com";
  const tokenEndpoint = "https://oauth2.googleapis.com/token";
  const keyId = "test-key";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const publicJwk = { ...await exportJWK(publicKey), kid: keyId, alg: "RS256" };
  const keys = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  keys.listen(0, "127.0.0.1");
  await once(keys, "listening");
  t.after(() => new Promise((resolve) => keys.close(resolve)));

  let consent;
  let claims;
  let tokenRequests = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === issuer + "/.well-known/openid-configuration") {
      return Response.json({
        issuer,
        authorization_endpoint: issuer + "/o/oauth2/v2/auth",
        token_endpoint: tokenEndpoint,
        jwks_uri: `http://127.0.0.1:${keys.address().port}/keys`,
      });
    }
    assert.equal(url, tokenEndpoint);
    assert.equal(options.method, "POST");
    assert.equal(options.body.get("redirect_uri"), consent.params.get("redirect_uri"));
    const challenge = createHash("sha256").update(options.body.get("code_verifier")).digest("base64url");
    assert.equal(challenge, consent.params.get("code_challenge"));
    tokenRequests++;
    const idToken = await new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: keyId })
      .setIssuer(issuer)
      .setAudience(settings.googleClientId)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    return Response.json({
      id_token: idToken,
      scope: consent.params.get("scope"),
      refresh_token: "fixture-refresh-token",
    });
  });

  const nonces = new Set();
  async function begin(path, cookie) {
    const redirect = await request(path, { status: 302, cookie });
    const params = new URL(redirect.location).searchParams;
    assert.equal(params.get("redirect_uri"), settings.origin + path + "/callback");
    assert.equal(params.get("code_challenge_method"), "S256");
    assert.ok(params.get("state"));
    const nonce = params.get("nonce");
    assert.ok(nonce);
    assert.ok(!nonces.has(nonce));
    nonces.add(nonce);
    consent = { params, cookie: [...redirect.cookies, cookie].filter(Boolean).join("; ") };
    return nonce;
  }

  async function finish(path, identityClaims, state = consent.params.get("state")) {
    claims = identityClaims;
    const query = new URLSearchParams({ code: "fixture-code", state });
    return request(path + "/callback?" + query, { status: 303, cookie: consent.cookie });
  }

  const signIn = "/api/auth/google";
  const identity = {
    sub: "fixture-google-account",
    name: "Fixture User",
    email: "pilot@example.COM",
    email_verified: true,
  };
  const failedSignIn = settings.origin + "/?signIn=failed";
  const nonce = await begin(signIn);
  assert.equal((await finish(signIn, { ...identity, nonce }, "bad-state")).location, failedSignIn);
  assert.equal(tokenRequests, 0);
  assert.equal((await pool.query("SELECT count(*) FROM sessions")).rows[0].count, "0");

  for (const badClaims of [{ ...identity }, { ...identity, nonce: "bad-nonce" }]) {
    await begin(signIn);
    const failed = await finish(signIn, badClaims);
    assert.equal(failed.location, failedSignIn);
    assert.ok(failed.cookies.every((cookie) => !cookie.startsWith(SESSION + "=")));
  }
  assert.equal((await pool.query("SELECT count(*) FROM sessions")).rows[0].count, "0");

  const outsiders = [
    { ...identity, sub: "outsider", email: "outsider@example.com" },
    { ...identity, sub: "unverified", email_verified: false },
    { sub: "no-email", name: "No Email" },
  ];
  for (const outsider of outsiders) {
    const denied = await finish(signIn, { ...outsider, nonce: await begin(signIn) });
    assert.equal(denied.location, settings.origin + "/?signIn=denied");
    assert.ok(denied.cookies.every((value) => !value.startsWith(SESSION + "=")));
  }
  assert.equal((await pool.query("SELECT count(*) FROM accounts WHERE provider = 'google'")).rows[0].count, "0");

  const signedIn = await finish(signIn, { ...identity, nonce: await begin(signIn) });
  assert.equal(signedIn.location, settings.origin + "/");
  const cookie = signedIn.cookies.find((value) => value.startsWith(SESSION + "="));
  assert.ok(cookie);
  assert.equal((await request("/api/session", { cookie })).body.user.name, identity.name);

  for (const service of Object.keys(SCOPES)) {
    const path = `/api/auth/google/connect/${service}`;
    await begin(path, cookie);
    assert.ok(consent.params.get("scope").split(" ").includes(SCOPES[service]));
    const failed = await finish(path, { ...identity, nonce: "bad-nonce" });
    assert.equal(failed.location, settings.origin + `/?connection=${service}-failed`);
    let integration = (await request("/api/integrations", { cookie })).body;
    assert.equal(integration[`${service}Connected`], false);
    const matchedNonce = await begin(path, cookie);
    const otherAccount = await finish(path, { sub: "other-account", nonce: matchedNonce });
    assert.equal(otherAccount.location, settings.origin + `/?connection=${service}-failed`);
    const connected = await finish(path, { ...identity, nonce: await begin(path, cookie) });
    assert.equal(connected.location, settings.origin + `/?connection=${service}`);
    integration = (await request("/api/integrations", { cookie })).body;
    assert.equal(integration[`${service}Connected`], true);
  }
});

test("manual inbox and Calendar retries reuse the stored cursor and avoid duplicates", async (t) => {
  const { request, workspace, pool, settings } = await startWorkspace(t, googleConfig);
  const accountId = randomUUID();
  const session = "fixture-google-session";
  const cookie = SESSION + "=" + session;
  const cipher = tokenCipher(settings);
  const item = INBOX.cases.find(({ message }) => message?.id === "msg-002");
  const { message } = item;
  const mime = [
    "From: " + message.from,
    "Subject: " + message.subject,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "",
    message.body,
  ].join("\r\n");
  const raw = {
    id: message.id,
    threadId: "fixture-thread",
    internalDate: String(Date.parse(message.receivedAt)),
    raw: Buffer.from(mime).toString("base64url"),
  };
  await withTransaction(pool, async (db) => {
    await db.query("INSERT INTO accounts (id, provider, subject, name) VALUES ($1, 'google', $2, 'Fixture')",
      [accountId, INBOX.mailboxId]);
    await db.query("INSERT INTO sessions VALUES ($1, $2, now() + interval '1 day')", [tokenHash(session), accountId]);
    await db.query("INSERT INTO google_integrations (account_id, gmail_refresh, calendar_refresh) VALUES ($1, $2, $3)",
      [accountId, cipher.encrypt("fixture-gmail"), cipher.encrypt("fixture-calendar")]);
    for (const app of INBOX.applications) {
      await addApplication(db, accountId, app.id, app.company, app.role, app.stage);
    }
  });

  const cursors = [];
  const exported = new Map();
  const calendarRequests = [];
  let modelRequests = 0;
  t.mock.method(globalThis, "fetch", async (value, options) => {
    const url = new URL(value);
    const resource = url.pathname.split("/").at(-1);
    if (url.hostname === "oauth2.googleapis.com") {
      return Response.json({ access_token: new URLSearchParams(options.body).get("refresh_token") + "-access" });
    }
    if (url.hostname === "gmail.googleapis.com") {
      assert.equal(options.headers.Authorization, "Bearer fixture-gmail-access");
      if (resource === "profile") return Response.json({ historyId: "100" });
      if (resource === "messages") return Response.json({ messages: [{ id: message.id }] });
      if (resource === "history") {
        cursors.push(url.searchParams.get("startHistoryId"));
        return Response.json({ historyId: "105", history: [{ messagesAdded: [{ message: { id: message.id } }] }] });
      }
      assert.equal(resource, message.id);
      return Response.json(raw);
    }
    if (url.hostname === "lumen.ncsa.illinois.edu") {
      assert.equal(options.headers.Authorization, "Bearer fixture-lumen-key");
      modelRequests++;
      if (modelRequests === 1) return new Response(null, { status: 503 });
      const model = JSON.parse(options.body);
      const input = JSON.parse(model.messages[1].content);
      assert.equal(input.subject, message.subject);
      const content = JSON.stringify({ proposal: fixtureModel(input) });
      return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
    }
    assert.equal(url.hostname, "www.googleapis.com");
    assert.equal(options.headers.Authorization, "Bearer fixture-calendar-access");
    const event = JSON.parse(options.body);
    const id = event.id || resource;
    calendarRequests.push(options.method);
    if (options.method === "POST" && exported.has(id)) return new Response(null, { status: 409 });
    exported.set(id, event);
    if (calendarRequests.length === 1) return new Response(null, { status: 503 });
    return Response.json({ id });
  });

  const sync = "/api/integrations/gmail/sync";
  const retry = "/api/integrations/retry";
  const status = async () => (await request("/api/integrations", { cookie })).body;
  const post = (path) => request(path, { method: "POST", cookie, status: 204 });
  await request(sync, { method: "POST", status: 401 });
  await post(sync);
  const failed = await status();
  assert.ok(failed.gmailError);
  assert.equal(failed.gmailLastSyncedAt, null);
  assert.equal(failed.gmailPending, 1);

  await post(sync);
  const imported = await status();
  assert.equal(imported.gmailError, null);
  assert.ok(imported.gmailLastSyncedAt);
  assert.equal(imported.gmailPending, 0);
  await post(sync);
  const { updates } = await workspace(cookie);
  assert.equal(updates.length, 1);
  assert.equal(modelRequests, 2);
  assert.deepEqual(cursors, ["100", "105"]);
  assert.equal(exported.size, 0);

  const confirmed = await request(`/api/email-updates/${encodeURIComponent(updates[0].id)}/decision`, {
    method: "POST", body: item.decision, cookie,
  });
  assert.ok(confirmed.body.event);
  let calendarStatus = await status();
  for (let attempt = 0; attempt < 50 && !calendarStatus.calendarError; attempt++) {
    await delay(20);
    calendarStatus = await status();
  }
  assert.match(calendarStatus.calendarError, /Retry sync/);
  assert.equal(calendarStatus.calendarPending, 1);
  await post(retry);
  await post(retry);
  const synced = await status();
  assert.equal(synced.calendarError, null);
  assert.equal(synced.calendarPending, 0);
  assert.equal(exported.size, 1);
  assert.deepEqual(calendarRequests, ["POST", "POST", "PUT"]);
  assert.equal(modelRequests, 2);
});

test("manual Discover refresh reuses fresh listings and retains the last good snapshot", async (t) => {
  const { request, workspace, pool } = await startWorkspace(t);
  const accountId = randomUUID();
  const session = "fixture-discover-session";
  const cookie = SESSION + "=" + session;
  await withTransaction(pool, async (db) => {
    await db.query("INSERT INTO accounts (id, provider, subject, name) VALUES ($1, 'google', 'discover-fixture', 'Fixture')",
      [accountId]);
    await db.query("INSERT INTO sessions VALUES ($1, $2, now() + interval '1 day')", [tokenHash(session), accountId]);
  });

  let requests = 0;
  let failInternships = false;
  t.mock.method(globalThis, "fetch", async (value) => {
    const url = new URL(value);
    assert.equal(url.hostname, "raw.githubusercontent.com");
    requests++;
    const isNewGrad = url.pathname.includes("/New-Grad-Positions/");
    if (failInternships && !isNewGrad) return new Response(null, { status: 503 });
    return Response.json([{
      id: "123",
      active: true,
      is_visible: true,
      category: "Software",
      title: "Software Engineer",
      company_name: isNewGrad ? "Fixture Graduate" : "Fixture Internship",
      locations: [isNewGrad ? "Chicago (Hybrid)" : "Seattle"],
      url: "https://example.com/apply",
    }]);
  });

  const refresh = (status) => request("/api/listings/refresh", { method: "POST", cookie, status });
  await refresh(204);
  await refresh(204);
  assert.equal(requests, 2);
  const preferences = { careerLevel: "New Grad", location: "Chicago", workArrangement: "Hybrid" };
  const saved = await request("/api/preferences", { method: "PUT", cookie, body: preferences });
  assert.deepEqual(saved.body, preferences);
  const { jobs } = await workspace(cookie);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].preferenceMatch, "perfect");
  const skipPath = "/api/skips/" + encodeURIComponent(jobs[0].id);
  await request(skipPath, { method: "PUT", cookie, body: { skipped: true }, status: 204 });
  assert.deepEqual((await workspace(cookie)).skippedJobIds, [jobs[0].id]);
  await request(skipPath, { method: "PUT", cookie, body: { skipped: false }, status: 204 });
  assert.deepEqual((await workspace(cookie)).skippedJobIds, []);

  await pool.query("UPDATE listing_refreshes SET refreshed_at = now() - interval '25 hours'");
  const before = await workspace(cookie);
  failInternships = true;
  await refresh(503);
  assert.equal(requests, 4);
  const after = await workspace(cookie);
  assert.deepEqual(after.jobs, before.jobs);
  assert.equal(after.listingsRefreshedAt, before.listingsRefreshedAt);
});
