import assert from "node:assert/strict";
import test from "node:test";
import { withTransaction } from "../db.js";
import { INBOX } from "../recruiting_email_harness.js";
import { addApplication } from "../workspace.js";
import { startWorkspace } from "./workspace-fixture.js";

const figmaPath = "/api/applications/demo:figma";
const signOutPath = "/api/auth/sign-out";

test("demo sessions, tracker edits, and reset are scoped to the signed-in account", async (t) => {
  const { request, openDemo, workspace } = await startWorkspace(t);
  assert.equal((await request("/api/session")).body.user, null);
  await request("/api/workspace", { status: 401 });
  const first = await openDemo();
  const second = await openDemo();
  const cookie = first.cookies.join("; ");
  const otherCookie = second.cookies.join("; ");
  assert.notEqual(first.body.user.id, second.body.user.id);
  const original = await workspace(cookie);
  assert.equal(original.syncMode, "manual");

  const notes = "Private demo note";
  await request(figmaPath, { method: "PATCH", body: { notes }, cookie, status: 204 });
  assert.equal((await request(figmaPath, { cookie })).body.notes, notes);
  assert.notEqual((await request(figmaPath, { cookie: otherCookie })).body.notes, notes);
  await request(figmaPath, { method: "PATCH", body: { notes: "Cross-origin change" }, cookie,
    status: 403, origin: "https://other.example" });
  assert.equal((await request(figmaPath, { cookie })).body.notes, notes);

  await request(signOutPath, { method: "POST", cookie, status: 204 });
  await request("/api/workspace", { cookie, status: 401 });
  const reopened = await openDemo(cookie);
  const reopenedCookie = reopened.cookies.join("; ");
  assert.equal(reopened.body.user.id, first.body.user.id);
  assert.equal((await request(figmaPath, { cookie: reopenedCookie })).body.notes, notes);
  await request("/api/demo/reset", { method: "POST", cookie: reopenedCookie, status: 204 });
  assert.deepEqual(await workspace(reopenedCookie), original);
});

test("a deferred constraint failure rolls back writes without reporting success", async (t) => {
  const { request, openDemo, pool } = await startWorkspace(t);
  const demo = await openDemo();
  const cookie = demo.cookies.join("; ");
  const { notes } = (await request(figmaPath, { cookie })).body;
  const rejectCommit = t.mock.method(console, "error", () => {});
  await pool.query(`
    CREATE FUNCTION reject_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'Deferred constraint fixture';
    END;
    $$;
    CREATE CONSTRAINT TRIGGER reject_note
      AFTER UPDATE ON applications DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (NEW.notes = 'Rejected note') EXECUTE FUNCTION reject_at_commit();
    CREATE CONSTRAINT TRIGGER reject_session
      AFTER INSERT OR DELETE ON sessions DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION reject_at_commit();
  `);

  const edit = await request(figmaPath, {
    method: "PATCH", body: { notes: "Rejected note" }, cookie, status: 500,
  });
  assert.deepEqual(edit.body, { detail: "Internal server error." });
  assert.equal((await request(figmaPath, { cookie })).body.notes, notes);
  const failedLogin = await request("/api/auth/demo", { method: "POST", status: 500 });
  assert.deepEqual(failedLogin.cookies, []);
  const failedLogout = await request(signOutPath, { method: "POST", cookie, status: 500 });
  assert.deepEqual(failedLogout.cookies, []);
  assert.equal((await request("/api/session", { cookie })).body.user.id, demo.body.user.id);
  assert.deepEqual(rejectCommit.mock.calls.map(({ arguments: [error] }) => error.code), [
    "P0001", "P0001", "P0001",
  ]);
});

test("shared review fixtures preserve the Express API and PostgreSQL contract", async (t) => {
  const { request, openDemo, workspace, pool } = await startWorkspace(t);
  const demo = await openDemo();
  const cookie = demo.cookies.join("; ");
  await withTransaction(pool, async (db) => {
    for (const { id, company, role, stage } of INBOX.applications) {
      await addApplication(db, demo.body.user.id, id, company, role, stage);
    }
  });
  const records = new Map();
  for (const item of INBOX.cases) {
    await t.test(item.name, async () => {
      const body = item.replayOf ? records.get(item.replayOf) : {
        source: { mailboxId: INBOX.mailboxId, messageId: item.message.id },
        from: item.message.from,
        receivedAt: item.message.receivedAt,
        ...item.record,
      };
      records.set(item.name, body);
      const before = await workspace(cookie);
      const recorded = await request("/api/email-updates", { method: "POST", body, cookie });
      assert.deepEqual(recorded.body, item.recorded);
      const pending = await workspace(cookie);
      assert.deepEqual([pending.apps, pending.events], [before.apps, before.events]);
      const decision = await request(`/api/email-updates/${encodeURIComponent(item.recorded.id)}/decision`, {
        method: "POST", body: item.decision, cookie,
      });
      assert.deepEqual(decision.body, item.decided);
      const after = await workspace(cookie);
      if (item.replayOf) {
        assert.deepEqual(after, before);
      } else {
        const app = after.apps.find(({ id }) => id === item.decided.appId);
        assert.equal(app.stage, item.decided.confirmedStage);
        if (item.decided.event) {
          const event = { ...item.decided.event, app: app.id };
          assert.deepEqual(after.events.filter(({ id }) => id === event.id), [event]);
        }
      }
    });
  }
});
