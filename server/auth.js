import crypto from "node:crypto";
import express from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { withTransaction } from "./db.js";
import { PROFILE, seedDemoWorkspace } from "./demo.js";
import { SCOPES } from "./google_providers.js";
import { asyncHandler, HttpError } from "./httpError.js";

export const router = express.Router();

export const SESSION = "cs409_session";
export const DEMO_COOKIE = "cs409_demo";
export const DEMO_PATH = "/api/auth/demo";
export const OAUTH_COOKIE = "cs409_oauth";
export const OAUTH_PATH = "/api/auth/google";
export const SESSION_SECONDS = 14 * 24 * 60 * 60;
export const GOOGLE_CALLBACK = "/api/auth/google/callback";
export const GOOGLE_SCOPES = "openid email profile";
const GOOGLE_DISCOVERY_URL =
  "https://accounts.google.com/.well-known/openid-configuration";

export function tokenHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function tokenUrlsafe(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

// Signed short-lived OAuth state cookie (replaces Starlette SessionMiddleware)
function signOAuthPayload(payload, secret) {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");
  return `${data}.${sig}`;
}

export function readOAuthSession(req, settings) {
  return verifyOAuthPayload(req.cookies?.[OAUTH_COOKIE], settings.oauthSessionSecret);
}

function verifyOAuthPayload(cookieValue, secret) {
  if (!cookieValue || typeof cookieValue !== "string") return null;
  const idx = cookieValue.indexOf(".");
  if (idx === -1) return null;
  const data = cookieValue.slice(0, idx);
  const sig = cookieValue.slice(idx + 1);
  const expected = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (parsed.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearOAuthSession(res, settings) {
  res.clearCookie(OAUTH_COOKIE, {
    path: OAUTH_PATH,
    httpOnly: true,
    sameSite: "lax",
    secure: settings.secureCookies,
  });
}

let cachedOidc = null;
async function getGoogleOidc() {
  if (cachedOidc) return cachedOidc;
  const res = await fetch(GOOGLE_DISCOVERY_URL);
  if (!res.ok) {
    throw new Error(`OIDC discovery failed (${res.status})`);
  }
  const metadata = await res.json();
  cachedOidc = {
    metadata,
    jwks: createRemoteJWKSet(new URL(metadata.jwks_uri)),
  };
  return cachedOidc;
}

function createGoogleOAuthClient({ name, clientId, clientSecret, scope, settings }) {
  return {
    name,
    async authorizeRedirect(req, res, redirectUri, extraParams = {}, sessionData = {}) {
      const { metadata } = await getGoogleOidc();
      const state = tokenUrlsafe(24);
      const nonce = tokenUrlsafe(24);
      const codeVerifier = tokenUrlsafe(48);
      const codeChallenge = crypto
        .createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");

      const signed = signOAuthPayload(
        {
          name,
          state,
          nonce,
          codeVerifier,
          redirectUri,
          sessionData,
          exp: Date.now() + 600 * 1000,
        },
        settings.oauthSessionSecret
      );

      res.cookie(OAUTH_COOKIE, signed, {
        maxAge: 600 * 1000,
        path: OAUTH_PATH,
        httpOnly: true,
        sameSite: "lax",
        secure: settings.secureCookies,
      });

      const url = new URL(metadata.authorization_endpoint);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("scope", scope);
      url.searchParams.set("state", state);
      url.searchParams.set("nonce", nonce);
      url.searchParams.set("code_challenge", codeChallenge);
      url.searchParams.set("code_challenge_method", "S256");
      for (const [k, v] of Object.entries(extraParams)) {
        if (v !== undefined && v !== null) {
          url.searchParams.set(k, String(v));
        }
      }
      return res.redirect(302, url.toString());
    },

    async authorizeAccessToken(req, res) {
      const saved = verifyOAuthPayload(
        req.cookies?.[OAUTH_COOKIE],
        settings.oauthSessionSecret
      );
      clearOAuthSession(res, settings);

      if (!saved?.nonce || saved.name !== name) {
        throw new Error("OAuth session missing or invalid.");
      }
      if (req.query.error) {
        throw new Error(`OAuth error: ${req.query.error}`);
      }
      if (!req.query.code || req.query.state !== saved.state) {
        throw new Error("OAuth state mismatch.");
      }

      const { metadata, jwks } = await getGoogleOidc();
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code: String(req.query.code),
        redirect_uri: saved.redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: saved.codeVerifier,
      });

      const tokenRes = await fetch(metadata.token_endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      if (!tokenRes.ok) {
        throw new Error(`Token exchange failed (${tokenRes.status})`);
      }
      const token = await tokenRes.json();

      if (!token.id_token) {
        throw new Error("OAuth ID token is missing.");
      }
      const { payload } = await jwtVerify(token.id_token, jwks, {
        issuer: [metadata.issuer, "accounts.google.com"],
        audience: clientId,
      });
      if (payload.nonce !== saved.nonce) {
        throw new Error("OAuth nonce mismatch.");
      }
      return { ...token, userinfo: payload };
    },
  };
}

export function configureGoogle(app, settings) {
  app.locals.google = null;
  app.locals.googleServices = {};

  if (!settings.googleEnabled) return;

  app.locals.google = createGoogleOAuthClient({
    name: "google",
    clientId: settings.googleClientId,
    clientSecret: settings.googleClientSecret,
    scope: GOOGLE_SCOPES,
    settings,
  });

  for (const [service, scope] of Object.entries(SCOPES)) {
    app.locals.googleServices[service] = createGoogleOAuthClient({
      name: service,
      clientId: settings.googleClientId,
      clientSecret: settings.googleClientSecret,
      scope: `openid ${scope}`,
      settings,
    });
  }
}

export async function sessionUser(db, req) {
  const token = req.cookies?.[SESSION];
  if (!token) return null;
  // Serialize changes for this account and read one coherent workspace between changes.
  const { rows } = await db.query(
    `SELECT a.id, a.provider, a.subject, a.name, a.preferences
     FROM sessions s
     JOIN accounts a ON a.id = s.account_id
     WHERE s.token_hash = $1 AND s.expires_at > now()
     FOR NO KEY UPDATE OF a`,
    [tokenHash(token)]
  );
  return rows[0] || null;
}

export async function requireUser(db, req) {
  const user = await sessionUser(db, req);
  if (!user) {
    throw new HttpError(401, "Sign in to continue.");
  }
  return user;
}

function withTx(handler) {
  return asyncHandler(async (req, res) => {
    const result = await withTransaction(req.app.locals.pool, (db) =>
      handler(req, db)
    );
    if (result === undefined) return res.status(204).end();
    return res.json(result);
  });
}

export function withUserTx(handler) {
  return withTx(async (req, db) => {
    const user = await requireUser(db, req);
    return handler(req, db, user);
  });
}

export function withAuthenticatedUser(handler) {
  return asyncHandler(async (req, res) => {
    // Release the account row lock before sync or a provider request.
    const user = await withTransaction(req.app.locals.pool, (db) =>
      requireUser(db, req)
    );
    await handler(req, res, user);
  });
}

export function publicUser(user) {
  if (!user) return null;
  return { id: user.id, name: user.name, demo: user.provider === "demo" };
}

export async function deleteSession(db, req) {
  const token = req.cookies?.[SESSION];
  if (token) {
    await db.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash(token)]);
  }
}

async function createSession(db, req, user) {
  await deleteSession(db, req);
  const token = tokenUrlsafe(32);
  await db.query(
    "INSERT INTO sessions VALUES ($1, $2, now() + make_interval(secs => $3))",
    [tokenHash(token), user.id, SESSION_SECONDS]
  );
  return token;
}

function setSessionCookie(res, token, settings) {
  res.cookie(SESSION, token, {
    maxAge: SESSION_SECONDS * 1000,
    httpOnly: true,
    sameSite: "lax",
    secure: settings.secureCookies,
  });
}

router.get(
  "/session",
  withTx(async (req, db) => {
    const user = await sessionUser(db, req);
    return {
      user: publicUser(user),
      googleEnabled: req.app.locals.settings.googleEnabled,
    };
  })
);

router.post(
  "/auth/demo",
  asyncHandler(async (req, res) => {
    const token = req.cookies?.[DEMO_COOKIE] || tokenUrlsafe(32);
    const subject = tokenHash(token);

    const { user, sessionToken } = await withTransaction(req.app.locals.pool, async (db) => {
      let { rows } = await db.query(
        `INSERT INTO accounts (id, provider, subject, name, preferences)
         VALUES ($1, 'demo', $2, $3, $4::jsonb)
         ON CONFLICT (provider, subject) DO NOTHING
         RETURNING id, provider, name, preferences`,
        [
          crypto.randomUUID(),
          subject,
          PROFILE.name,
          JSON.stringify(PROFILE.preferences),
        ]
      );

      let user = rows[0];
      if (!user) {
        ({ rows } = await db.query(
          `SELECT id, provider, name, preferences
           FROM accounts
           WHERE provider = 'demo' AND subject = $1`,
          [subject]
        ));
        user = rows[0];
      } else {
        await seedDemoWorkspace(db, user);
      }
      return { user, sessionToken: await createSession(db, req, user) };
    });

    const settings = req.app.locals.settings;
    setSessionCookie(res, sessionToken, settings);
    res.cookie(DEMO_COOKIE, token, {
      maxAge: 90 * 24 * 60 * 60 * 1000,
      path: DEMO_PATH,
      httpOnly: true,
      sameSite: "lax",
      secure: settings.secureCookies,
    });
    res.json({ user: publicUser(user) });
  })
);

router.post(
  "/auth/sign-out",
  asyncHandler(async (req, res) => {
    await withTransaction(req.app.locals.pool, (db) => deleteSession(db, req));
    res.clearCookie(SESSION, {
      httpOnly: true,
      sameSite: "lax",
      secure: req.app.locals.settings.secureCookies,
    });
    res.status(204).end();
  })
);

router.get(
  "/auth/google",
  asyncHandler(async (req, res) => {
    const google = req.app.locals.google;
    if (!google) {
      throw new HttpError(503, "Google sign-in is unavailable.");
    }
    const redirectUri = req.app.locals.settings.origin + GOOGLE_CALLBACK;
    await google.authorizeRedirect(req, res, redirectUri);
  })
);

router.get(
  "/auth/google/callback",
  asyncHandler(async (req, res) => {
    const google = req.app.locals.google;
    const settings = req.app.locals.settings;
    if (!google) {
      throw new HttpError(503, "Google sign-in is unavailable.");
    }

    try {
      const token = await google.authorizeAccessToken(req, res);
      const claims = token.userinfo || {};
      const subject = claims.sub;
      if (subject && !settings.allowsGoogleSignIn(claims)) {
        clearOAuthSession(res, settings);
        return res.redirect(303, `${settings.origin}/?signIn=denied`);
      }
      if (subject) {
        const sessionToken = await withTransaction(req.app.locals.pool, async (db) => {
          const { rows } = await db.query(
            `INSERT INTO accounts (id, provider, subject, name)
             VALUES ($1, 'google', $2, $3)
             ON CONFLICT (provider, subject) DO UPDATE SET name = EXCLUDED.name
             RETURNING id`,
            [crypto.randomUUID(), subject, claims.name || "Google account"]
          );
          return createSession(db, req, rows[0]);
        });
        setSessionCookie(res, sessionToken, settings);
        return res.redirect(303, `${settings.origin}/`);
      }
    } catch {
      // Fall through to failed sign-in redirect
    }

    clearOAuthSession(res, settings);
    return res.redirect(303, `${settings.origin}/?signIn=failed`);
  })
);
