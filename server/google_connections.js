import express from "express";
import { z } from "zod";
import {
  clearOAuthSession,
  readOAuthSession,
  requireUser,
  withSyncUser,
  withUserTx,
} from "./auth.js";
import { withTransaction } from "./db.js";
import { SCOPES, tokenCipher } from "./google_providers.js";
import { syncAccount } from "./google_sync.js";
import { asyncHandler, HttpError } from "./httpError.js";
import { parseBody } from "./models.js";

export const router = express.Router();
const CONNECT = "/auth/google/connect/";

const GmailPreferenceSchema = z
  .object({
    autoConfirm: z.boolean(),
  })
  .strict();

function googleUser(user) {
  if (user.provider !== "google") {
    throw new HttpError(403, "Sign in with Google to connect an account.");
  }
  return user.id;
}

function googleClient(req, service) {
  if (!(service in SCOPES)) {
    throw new HttpError(404, "Integration not found.");
  }
  const client = req.app.locals.googleServices?.[service];
  if (!client) {
    throw new HttpError(503, "Google connections are unavailable.");
  }
  return client;
}

export function wakeSync(req) {
  req.app.locals.wakeSyncSignal?.();
}

router.get(
  "/integrations",
  withUserTx(async (req, res, db, user) => {
    const accountId = googleUser(user);
    const { rows: intRows } = await db.query(
      "SELECT * FROM google_integrations WHERE account_id = $1",
      [accountId]
    );
    const row = intRows[0] || {};

    const { rows: calRows } = await db.query(
      "SELECT count(*) AS total FROM calendar_sync WHERE account_id = $1 AND synced_revision < revision",
      [accountId]
    );
    const { rows: gmailRows } = await db.query(
      "SELECT count(*) AS total FROM gmail_messages WHERE account_id = $1 AND NOT processed",
      [accountId]
    );

    const settings = req.app.locals.settings;
    res.json({
      googleEnabled: settings.googleEnabled,
      modelEnabled: Boolean(settings.recruitingApiKey),
      modelProvider: settings.recruitingProvider,
      gmailConnected: Boolean(row.gmail_refresh),
      calendarConnected: Boolean(row.calendar_refresh),
      autoConfirm: row.auto_confirm ?? false,
      calendarPending: Number(calRows[0].total),
      gmailError: row.gmail_error ?? null,
      calendarError: row.calendar_error ?? null,
      gmailLastSyncedAt: row.gmail_last_synced_at ?? null,
      gmailPending: Number(gmailRows[0].total),
    });
  })
);

router.put(
  "/integrations/gmail",
  withUserTx(async (req, res, db, user) => {
    const edit = parseBody(GmailPreferenceSchema, req.body);
    const accountId = googleUser(user);
    await db.query(
      `INSERT INTO google_integrations (account_id, auto_confirm)
       VALUES ($1, $2)
       ON CONFLICT (account_id) DO UPDATE SET auto_confirm = EXCLUDED.auto_confirm`,
      [accountId, edit.autoConfirm]
    );
    res.status(204).end();
  })
);

router.delete(
  "/integrations/:service",
  withUserTx(async (req, res, db, user) => {
    const accountId = googleUser(user);
    const { service } = req.params;
    if (!(service in SCOPES)) {
      throw new HttpError(404, "Integration not found.");
    }
    await db.query(
      `UPDATE google_integrations
       SET ${service}_refresh = NULL, ${service}_error = NULL
       WHERE account_id = $1`,
      [accountId]
    );
    res.status(204).end();
  })
);

router.post(
  "/integrations/gmail/sync",
  withSyncUser(async (req, res, user) => {
    const accountId = googleUser(user);
    const settings = req.app.locals.settings;
    if (!settings.googleEnabled || !settings.recruitingApiKey) {
      throw new HttpError(503, "Recruiting email extraction is unavailable.");
    }

    const connected = await withTransaction(req.app.locals.pool, async (db) => {
      const { rows } = await db.query(
        "SELECT 1 FROM google_integrations WHERE account_id = $1 AND gmail_refresh IS NOT NULL",
        [accountId]
      );
      return rows.length > 0;
    });
    if (!connected) {
      throw new HttpError(409, "Connect Gmail before syncing your inbox.");
    }

    // Auto-confirmed mail can enqueue Calendar events during the same request.
    const started = await syncAccount(settings, accountId);
    if (!started) {
      throw new HttpError(
        409,
        "A sync is already running. Try again when it finishes."
      );
    }
    res.status(204).end();
  })
);

router.post(
  "/integrations/retry",
  withSyncUser(async (req, res, user) => {
    const accountId = googleUser(user);
    const settings = req.app.locals.settings;
    if (settings.syncMode === "automatic") {
      wakeSync(req);
    } else {
      const started = await syncAccount(settings, accountId, {
        services: ["calendar"],
      });
      if (!started) {
        throw new HttpError(
          409,
          "A sync is already running. Try again when it finishes."
        );
      }
    }
    res.status(204).end();
  })
);

router.get(
  "/email-updates/:updateId/source",
  withUserTx(async (req, res, db, user) => {
    const accountId = googleUser(user);
    const { rows } = await db.query(
      `SELECT m.payload
       FROM email_updates u
       JOIN gmail_messages m
         ON m.account_id = u.account_id
        AND m.id = u.proposal->'source'->>'messageId'
       WHERE u.account_id = $1 AND u.id = $2 AND m.payload IS NOT NULL`,
      [accountId, req.params.updateId]
    );
    if (rows.length === 0) {
      throw new HttpError(404, "Imported message not found.");
    }
    res.json(rows[0].payload);
  })
);

router.get(
  `${CONNECT}:service`,
  withUserTx(async (req, res, db, user) => {
    const { service } = req.params;
    const accountId = googleUser(user);
    const google = googleClient(req, service);
    const settings = req.app.locals.settings;

    if (service === "gmail" && !settings.recruitingApiKey) {
      throw new HttpError(503, "Recruiting email extraction is unavailable.");
    }
    const { rows } = await db.query(
      "SELECT subject FROM accounts WHERE id = $1",
      [accountId]
    );
    const subject = rows[0].subject;

    await google.authorizeRedirect(
      req,
      res,
      `${settings.origin}/api${CONNECT}${service}/callback`,
      { access_type: "offline", prompt: "consent", login_hint: subject },
      { [`connect_${service}`]: String(accountId) }
    );
  })
);

router.get(
  `${CONNECT}:service/callback`,
  asyncHandler(async (req, res) => {
    const { service } = req.params;
    const settings = req.app.locals.settings;
    let shouldWake = false;

    const redirectUrl = await withTransaction(req.app.locals.pool, async (db) => {
      const user = await requireUser(db, req);
      const accountId = googleUser(user);
      const google = googleClient(req, service);

      const oauthSession = readOAuthSession(req, settings);
      const expected = oauthSession?.sessionData?.[`connect_${service}`];
      if (expected !== String(accountId)) {
        clearOAuthSession(res, settings);
        throw new HttpError(
          400,
          "Restart the Google connection from this workspace."
        );
      }

      const { rows } = await db.query(
        "SELECT subject FROM accounts WHERE id = $1",
        [accountId]
      );
      const subject = rows[0].subject;

      try {
        const token = await google.authorizeAccessToken(req, res);
        const sameUser = token.userinfo?.sub === subject;
        const scopes = (token.scope || "").split(/\s+/);
        if (sameUser && scopes.includes(SCOPES[service]) && token.refresh_token) {
          const secret = tokenCipher(settings).encrypt(token.refresh_token);
          await db.query(
            `INSERT INTO google_integrations (account_id, ${service}_refresh)
             VALUES ($1, $2)
             ON CONFLICT (account_id) DO UPDATE SET
               ${service}_refresh = EXCLUDED.${service}_refresh,
               ${service}_error = NULL`,
            [accountId, secret]
          );
          shouldWake = true;
          return `${settings.origin}/?connection=${service}`;
        }
      } catch {
        // Fall through to failed connection redirect
      }

      clearOAuthSession(res, settings);
      return `${settings.origin}/?connection=${service}-failed`;
    });

    if (shouldWake) {
      setImmediate(() => wakeSync(req));
    }
    return res.redirect(303, redirectUrl);
  })
);