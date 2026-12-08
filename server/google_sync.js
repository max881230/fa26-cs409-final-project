import pg from "pg";
import { decideSuggestion, recordSuggestion } from "./email_updates.js";
import {
  accessToken,
  Calendar,
  Gmail,
  HttpClientError,
  InvalidTokenError,
} from "./google_providers.js";
import {
  MAX_NAME_LENGTH,
  parseDecision,
  RecordSuggestionSchema,
} from "./models.js";
import { recordMessage } from "./recruiting_email.js";
import { RecruitingModel } from "./recruiting_model.js";
import { lookupApplications } from "./workspace.js";

const RECRUITING =
  /\b(application|apply|applied|applying|interview|assessment|offer|recruit\w*|candidate|candidacy|hiring|phone screen|coding challenge|next steps)\b/i;
const JOB_ALERT = /\bjob[\s-]+alerts?\b/i;

const STAGE_ACTIONS = {
  Saved: new Set(["Applied", "Interviewing", "Offered", "Rejected"]),
  Applied: new Set(["Applied", "Interviewing", "Offered", "Rejected"]),
  Interviewing: new Set(["Interviewing", "Offered", "Rejected"]),
  Offered: new Set(["Offered"]),
};

const MANUAL_REVIEW = { title: "Recruiting message needs review" };

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buffersEqual(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.isBuffer(a) ? a : Buffer.from(a);
  const bufB = Buffer.isBuffer(b) ? b : Buffer.from(b);
  return bufA.equals(bufB);
}

async function runTx(client, fn) {
  await client.query("BEGIN");
  try {
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback errors
    }
    throw err;
  }
}

export async function decideAndQueue(db, accountId, updateId, decision) {
  const { rows } = await db.query(
    "SELECT decision IS NULL AS pending FROM email_updates WHERE account_id = $1 AND id = $2",
    [accountId, updateId]
  );
  const pending = rows[0];
  const result = await decideSuggestion(db, accountId, updateId, decision);
  if (pending?.pending && result.event) {
    await db.query(
      `INSERT INTO calendar_sync (account_id, event_id)
       VALUES ($1, $2)
       ON CONFLICT (account_id, event_id)
       DO UPDATE SET revision = calendar_sync.revision + 1`,
      [accountId, result.event.id]
    );
  }
  return result;
}

class DatabaseOperations {
  constructor(db, accountId, applications) {
    this.db = db;
    this.accountId = accountId;
    this.applications = applications;
    this.created = false;
  }

  static async create(db, accountId) {
    const applications = await lookupApplications(db, accountId);
    return new DatabaseOperations(db, accountId, applications);
  }

  async listApplications() {
    return { applications: this.applications };
  }

  async recordSuggestion(suggestion) {
    // Limit the review summary while keeping the full sender in the source message.
    const parsed = RecordSuggestionSchema.safeParse({
      ...suggestion,
      from: String(suggestion.from || "").slice(0, MAX_NAME_LENGTH),
    });
    if (!parsed.success) {
      throw new Error(parsed.error.issues.map((i) => i.message).join("; "));
    }
    const record = parsed.data;
    const updateId = `gmail:${record.source.mailboxId}:${record.source.messageId}`;
    const { rows } = await this.db.query(
      "SELECT 1 FROM email_updates WHERE account_id = $1 AND id = $2",
      [this.accountId, updateId]
    );
    this.created = rows.length === 0;
    return recordSuggestion(this.db, this.accountId, record);
  }
}

function autoStage(outcome, message, applications) {
  const record = outcome.suggestion;
  if (outcome.recorded.status !== "pending" || !record.appId) {
    return null;
  }
  const { suggestedStage: stage, event } = record;
  if (
    event &&
    (event.when === null ||
      (event.action === "replace" && !event.replacesEventId))
  ) {
    return null;
  }
  const app = applications.find((a) => a.id === record.appId);
  if (!app || !STAGE_ACTIONS[app.stage]?.has(stage)) {
    return null;
  }
  // Exact application matches also require the company and role to appear in the email.
  const source = `${message.from} ${message.subject} ${message.body}`
    .toLowerCase()
    .split(/\s+/)
    .join(" ");
  for (const value of [app.company, app.role]) {
    const name = escapeRegex(value.toLowerCase().split(/\s+/).join(" "));
    if (!new RegExp(`(?<!\\w)${name}(?!\\w)`).test(source)) {
      return null;
    }
  }
  return stage;
}

async function activeConnection(db, accountId, service, token) {
  // Use the same per-account transaction lock as the session dependency.
  await db.query("SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE", [
    accountId,
  ]);
  const { rows } = await db.query(
    "SELECT * FROM google_integrations WHERE account_id = $1",
    [accountId]
  );
  const row = rows[0];
  return row && buffersEqual(row[`${service}_refresh`], token) ? row : null;
}

function parseFromHeader(fromHeader) {
  const value = String(fromHeader || "").trim();
  const angleMatch = /^(.*?)<([^<>]+)>\s*$/.exec(value);
  if (angleMatch) {
    return {
      name: angleMatch[1].trim().replace(/^["']|["']$/g, ""),
      address: angleMatch[2].trim(),
    };
  }
  return { name: "", address: value };
}

function isLinkedinJobAlert(message) {
  const { name, address } = parseFromHeader(message.from);
  const atIdx = address.lastIndexOf("@");
  const domain = atIdx === -1 ? "" : address.slice(atIdx + 1).toLowerCase();
  return (
    (domain === "linkedin.com" || domain.endsWith(".linkedin.com")) &&
    (JOB_ALERT.test(name) || JOB_ALERT.test(message.subject || ""))
  );
}

async function importGmail(db, account, gmail, extract) {
  const accountId = account.account_id;
  const token = account.gmail_refresh;
  const [cursor, ids] = await gmail.discover(account.gmail_cursor);

  const uniqueIds = [...new Set(ids)];
  const stillConnected = await runTx(db, async () => {
    if (!(await activeConnection(db, accountId, "gmail", token))) {
      return false;
    }
    if (uniqueIds.length > 0) {
      await db.query(
        `INSERT INTO gmail_messages (account_id, id)
         SELECT $1, id FROM UNNEST($2::text[]) AS id
         ON CONFLICT DO NOTHING`,
        [accountId, uniqueIds]
      );
    }
    await db.query(
      "UPDATE google_integrations SET gmail_cursor = $1 WHERE account_id = $2",
      [cursor, accountId]
    );
    return true;
  });
  if (!stillConnected) return false;

  // Fetch message dates first. Gmail list ordering is unsuitable for applying reschedules.
  const { rows: missing } = await db.query(
    `SELECT id FROM gmail_messages
     WHERE account_id = $1 AND NOT processed AND payload IS NULL
     ORDER BY id LIMIT 100`,
    [accountId]
  );

  for (const row of missing) {
    let message = await gmail.message(row.id);
    if (
      message &&
      !RECRUITING.test(`${message.subject}\n${message.body.slice(0, 16000)}`)
    ) {
      message = null;
    }
    const ok = await runTx(db, async () => {
      if (!(await activeConnection(db, accountId, "gmail", token))) {
        return false;
      }
      await db.query(
        "UPDATE gmail_messages SET payload = $1::jsonb, processed = $2 WHERE account_id = $3 AND id = $4",
        [message ? JSON.stringify(message) : null, message === null, accountId, row.id]
      );
      return true;
    });
    if (!ok) return false;
  }
  if (missing.length === 100) {
    return true;
  }

  const { rows: pending } = await db.query(
    `SELECT id, payload FROM gmail_messages
     WHERE account_id = $1 AND NOT processed
     ORDER BY (payload->>'receivedAt')::timestamptz, id
     LIMIT 20`,
    [accountId]
  );

  for (const row of pending) {
    const message = row.payload;
    let extraction = null;
    if (!isLinkedinJobAlert(message)) {
      try {
        extraction = await extract({
          from: message.from,
          subject: message.subject,
          receivedAt: message.receivedAt,
          body: message.body.slice(0, 16000),
        });
      } catch (err) {
        if (err instanceof HttpClientError) throw err;
        extraction = MANUAL_REVIEW;
      }
    }

    const ok = await runTx(db, async () => {
      const settingsRow = await activeConnection(db, accountId, "gmail", token);
      if (!settingsRow) return false;

      if (extraction !== null) {
        const operations = await DatabaseOperations.create(db, accountId);
        let outcome;
        try {
          outcome = await recordMessage(
            account.subject,
            message,
            async () => extraction,
            operations
          );
        } catch {
          outcome = await recordMessage(
            account.subject,
            message,
            async () => MANUAL_REVIEW,
            operations
          );
        }
        let stage = null;
        if (operations.created && settingsRow.auto_confirm) {
          stage = autoStage(outcome, message, operations.applications);
        }
        if (stage) {
          await decideAndQueue(
            db,
            accountId,
            outcome.recorded.id,
            parseDecision({ status: "accepted", stage })
          );
        }
      }

      await db.query(
        "UPDATE gmail_messages SET processed = true, payload = $1::jsonb WHERE account_id = $2 AND id = $3",
        [extraction !== null ? JSON.stringify(message) : null, accountId, row.id]
      );
      return true;
    });
    if (!ok) return false;
  }

  return true;
}

async function exportCalendar(db, account, calendar) {
  const accountId = account.account_id;
  const { rows } = await db.query(
    `SELECT q.event_id, q.external_id, q.revision, e.details, a.company
     FROM calendar_sync q
     JOIN events e ON (e.account_id, e.id) = (q.account_id, q.event_id)
     JOIN applications a ON (a.account_id, a.id) = (e.account_id, e.app_id)
     WHERE q.account_id = $1 AND q.synced_revision < q.revision
     ORDER BY q.event_id LIMIT 25`,
    [accountId]
  );

  let failed = false;
  for (const row of rows) {
    let externalId;
    try {
      externalId = await calendar.sync(
        accountId,
        row.details,
        row.company,
        row.external_id
      );
    } catch (err) {
      if (err instanceof HttpClientError) {
        failed = true;
        continue;
      }
      throw err;
    }

    const ok = await runTx(db, async () => {
      if (
        !(await activeConnection(
          db,
          accountId,
          "calendar",
          account.calendar_refresh
        ))
      ) {
        return false;
      }
      await db.query(
        `UPDATE calendar_sync
         SET external_id = $1, synced_revision = $2
         WHERE account_id = $3 AND event_id = $4`,
        [externalId, row.revision, accountId, row.event_id]
      );
      return true;
    });
    if (!ok) return false;
  }

  return failed;
}

export async function syncAccount(
  settings,
  accountId,
  { services = ["gmail", "calendar"], fetchImpl = globalThis.fetch } = {}
) {
  // Dedicated connection so pg_try_advisory_lock is automatically released on close.
  const db = new pg.Client({
    connectionString: settings.databaseUrl,
    connectionTimeoutMillis: 5000,
  });
  await db.connect();

  try {
    const { rows: lockRows } = await db.query(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 409)) AS acquired",
      [String(accountId)]
    );
    if (!lockRows[0].acquired) {
      return false;
    }

    const { rows: acctRows } = await db.query(
      `SELECT g.*, a.subject
       FROM google_integrations g
       JOIN accounts a ON a.id = g.account_id
       WHERE g.account_id = $1 AND a.provider = 'google'`,
      [accountId]
    );
    const account = acctRows[0];
    if (!account) {
      return true;
    }

    for (const service of services) {
      const encrypted = account[`${service}_refresh`];
      if (!encrypted || (service === "gmail" && !settings.recruitingApiKey)) {
        continue;
      }
      if (service === "calendar") {
        const { rows: queued } = await db.query(
          `SELECT 1 FROM calendar_sync
           WHERE account_id = $1 AND synced_revision < revision
           LIMIT 1`,
          [accountId]
        );
        if (queued.length === 0) continue;
      }

      let error = null;
      let gmailSucceeded = false;
      try {
        const token = await accessToken(fetchImpl, settings, encrypted);
        if (service === "gmail") {
          const model = new RecruitingModel(fetchImpl, settings);
          gmailSucceeded = await importGmail(
            db,
            account,
            new Gmail(fetchImpl, token),
            (payload) => model.extract(payload)
          );
        } else if (
          await exportCalendar(db, account, new Calendar(fetchImpl, token))
        ) {
          error =
            settings.syncMode === "manual"
              ? "Google Calendar sync failed. Choose Retry sync to try again."
              : "Google Calendar sync failed. It will retry automatically.";
        }
      } catch (failure) {
        if (
          failure instanceof HttpClientError ||
          failure instanceof InvalidTokenError ||
          failure instanceof Error
        ) {
          console.info(`${service} sync failed (${failure.name || "Error"})`);
          error = `${
            service === "gmail" ? "Gmail" : "Google Calendar"
          } sync failed. Reconnect if it persists.`;
        } else {
          throw failure;
        }
      }

      if (gmailSucceeded) {
        await db.query(
          `UPDATE google_integrations
           SET gmail_last_synced_at = clock_timestamp(), gmail_error = NULL
           WHERE account_id = $1 AND gmail_refresh = $2`,
          [accountId, encrypted]
        );
      } else {
        await db.query(
          `UPDATE google_integrations
           SET ${service}_error = $1
           WHERE account_id = $2 AND ${service}_refresh = $3`,
          [error, accountId, encrypted]
        );
      }
    }

    return true;
  } finally {
    await db.end();
  }
}

export async function syncIntegrations(settings, { fetchImpl = globalThis.fetch } = {}) {
  const db = new pg.Client({
    connectionString: settings.databaseUrl,
    connectionTimeoutMillis: 5000,
  });
  await db.connect();

  let accounts;
  try {
    const { rows } = await db.query(
      `SELECT g.account_id
       FROM google_integrations g
       WHERE g.gmail_refresh IS NOT NULL
          OR (g.calendar_refresh IS NOT NULL AND EXISTS (
                SELECT 1 FROM calendar_sync q
                WHERE q.account_id = g.account_id AND q.synced_revision < q.revision
              ))`
    );
    accounts = rows;
  } finally {
    await db.end();
  }

  for (const row of accounts) {
    await syncAccount(settings, row.account_id, { fetchImpl });
  }
}