import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Settings, createPool, migrate, withTransaction } from "../db.js";
import { loadDemoListings } from "../demo.js";
import { createApp } from "../main.js";

const fetchLocal = globalThis.fetch;

export async function startWorkspace(t, config = {}) {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  assert.ok(databaseUrl, "Set TEST_DATABASE_URL to a disposable PostgreSQL database.");

  const admin = createPool(new Settings({ databaseUrl }));
  const schema = "test_" + randomUUID().replaceAll("-", "");
  const scopedDatabaseUrl = new URL(databaseUrl);
  scopedDatabaseUrl.searchParams.set("options", "-c search_path=" + schema);
  const settings = new Settings({
    databaseUrl: scopedDatabaseUrl.toString(),
    syncMode: "manual",
    ...config,
  });
  let app;
  let server;
  let schemaCreated = false;
  t.after(async () => {
    try {
      if (server?.listening) await new Promise((resolve) => server.close(resolve));
      if (app) await app.locals.pool.end();
      if (schemaCreated) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });

  await admin.query(`CREATE SCHEMA ${schema}`);
  schemaCreated = true;
  await migrate(settings);
  app = createApp(settings);
  const pool = app.locals.pool;
  await withTransaction(pool, loadDemoListings);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;

  async function request(path, { method = "GET", body, cookie, status = 200, origin = settings.origin } = {}) {
    const headers = { origin };
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetchLocal(url + path, {
      method,
      headers,
      body: JSON.stringify(body),
      redirect: "manual",
    });
    const text = await res.text();
    assert.equal(res.status, status, `${method} ${path}: ${text}`);
    return {
      body: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text,
      cookies: res.headers.getSetCookie().map((value) => value.split(";")[0]),
      location: res.headers.get("location"),
    };
  }

  function openDemo(cookie) {
    return request("/api/auth/demo", { method: "POST", cookie });
  }

  async function workspace(cookie) {
    return (await request("/api/workspace", { cookie })).body;
  }

  return { request, openDemo, workspace, pool, settings };
}
