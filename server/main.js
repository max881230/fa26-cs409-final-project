import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cookieParser from "cookie-parser";
import express from "express";

import * as auth from "./auth.js";
import { withAuthenticatedUser, withUserTx } from "./auth.js";
import { createPool, ROOT, Settings, withTransaction } from "./db.js";
import { resetDemoWorkspace } from "./demo.js";
import { refreshListings } from "./discovery.js";
import { recordSuggestion } from "./email_updates.js";
import { router as connectionsRouter, wakeSync } from "./google_connections.js";
import { decideAndQueue, syncAccount, syncIntegrations } from "./google_sync.js";
import { asyncHandler, HttpError } from "./httpError.js";
import {
  EditApplicationSchema,
  parseBody,
  parseDecision,
  PreferencesSchema,
  RecordSuggestionSchema,
  SkipListingSchema,
  TrackListingSchema,
} from "./models.js";
import {
  activity,
  changeStage,
  getApplication,
  getListing,
  loadWorkspace,
  lookupApplications,
  removeApplication,
  trackListing,
} from "./workspace.js";

const apiRouter = express.Router();

apiRouter.get(
  "/workspace",
  withUserTx(async (req, db, user) => {
    const workspace = await loadWorkspace(db, user);
    return { ...workspace, syncMode: req.app.locals.settings.syncMode };
  })
);

apiRouter.post(
  "/demo/reset",
  withUserTx(async (_req, db, user) => {
    if (user.provider !== "demo") {
      throw new HttpError(403, "Reset is only available in demo workspaces.");
    }
    await resetDemoWorkspace(db, user);
  })
);

apiRouter.get(
  "/applications",
  withUserTx(async (_req, db, user) => {
    return { applications: await lookupApplications(db, user.id) };
  })
);

apiRouter.get(
  "/applications/:appId",
  withUserTx(async (req, db, user) => {
    const { job, ...app } = await getApplication(db, user.id, req.params.appId);
    return { ...(job || {}), ...app };
  })
);

apiRouter.patch(
  "/applications/:appId",
  withUserTx(async (req, db, user) => {
    const edit = parseBody(EditApplicationSchema, req.body);
    const accountId = user.id;
    const appId = req.params.appId;
    const app = await getApplication(db, accountId, appId);

    if (edit.stage && edit.stage !== app.stage) {
      await changeStage(
        db,
        accountId,
        appId,
        edit.stage,
        activity(`Stage changed to ${edit.stage}`, "Manually updated")
      );
    }
    if (edit.notes !== undefined && edit.notes !== null) {
      await db.query(
        "UPDATE applications SET notes = $1 WHERE account_id = $2 AND id = $3",
        [edit.notes, accountId, appId]
      );
    }
  })
);

apiRouter.delete(
  "/applications/:appId",
  withUserTx(async (req, db, user) => {
    await removeApplication(db, user.id, req.params.appId);
  })
);

apiRouter.put(
  "/tracker/listings/:listingId",
  withUserTx(async (req, db, user) => {
    const edit = parseBody(TrackListingSchema, req.body);
    await trackListing(db, user, req.params.listingId, edit.stage);
  })
);

apiRouter.post(
  "/listings/refresh",
  withAuthenticatedUser(async (req, res, user) => {
    if (user.provider !== "google") {
      throw new HttpError(403, "The demo uses a sample job catalog.");
    }
    try {
      await refreshListings(req.app.locals.settings);
    } catch (failure) {
      console.warn(`Discover refresh failed (${failure.name || "Error"})`);
      throw new HttpError(
        503,
        "Could not refresh Discover. Try opening it again."
      );
    }
    res.status(204).end();
  })
);

apiRouter.put(
  "/skips/:listingId",
  withUserTx(async (req, db, user) => {
    const edit = parseBody(SkipListingSchema, req.body);
    const listingId = req.params.listingId;
    await getListing(db, user, listingId);
    if (edit.skipped) {
      await db.query(
        "INSERT INTO skips VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [user.id, listingId]
      );
    } else {
      await db.query(
        "DELETE FROM skips WHERE account_id = $1 AND listing_id = $2",
        [user.id, listingId]
      );
    }
  })
);

apiRouter.put(
  "/preferences",
  withUserTx(async (req, db, user) => {
    const values = parseBody(PreferencesSchema, req.body);
    await db.query("UPDATE accounts SET preferences = $1::jsonb WHERE id = $2", [
      JSON.stringify(values),
      user.id,
    ]);
    return values;
  })
);

apiRouter.post(
  "/email-updates",
  withUserTx(async (req, db, user) => {
    const record = parseBody(RecordSuggestionSchema, req.body);
    return recordSuggestion(db, user.id, record);
  })
);

apiRouter.post(
  "/email-updates/:updateId/decision",
  asyncHandler(async (req, res) => {
    const decision = parseDecision(req.body);
    let user;
    const result = await withTransaction(req.app.locals.pool, async (db) => {
      user = await auth.requireUser(db, req);
      return decideAndQueue(db, user.id, req.params.updateId, decision);
    });

    // Run background sync after the DB transaction has committed
    if (result.event && user.provider === "google") {
      const settings = req.app.locals.settings;
      if (settings.syncMode === "manual") {
        setImmediate(() => {
          syncAccount(settings, user.id, { services: ["calendar"] }).catch((err) =>
            console.warn(`Background calendar sync failed (${err.name || "Error"})`)
          );
        });
      } else {
        setImmediate(() => wakeSync(req));
      }
    }
    res.json(result);
  })
);

apiRouter.all("*", (_req, _res, next) => {
  next(new HttpError(404, "API route not found."));
});

export function startBackgroundWorkers(app) {
  const settings = app.locals.settings;
  if (!settings.googleEnabled || settings.syncMode === "manual") {
    return () => {};
  }

  let stopped = false;
  let syncTimer = null;
  let wakeResolve = null;

  app.locals.wakeSyncSignal = () => {
    if (wakeResolve) {
      const resolve = wakeResolve;
      wakeResolve = null;
      resolve();
    }
  };

  const waitOrWake = (ms) =>
    new Promise((resolve) => {
      wakeResolve = () => {
        clearTimeout(syncTimer);
        resolve();
      };
      syncTimer = setTimeout(() => {
        wakeResolve = null;
        resolve();
      }, ms);
    });

  (async () => {
    while (!stopped) {
      try {
        await syncIntegrations(settings);
      } catch (err) {
        console.warn(`Google integration database unavailable (${err.name || "Error"})`);
      }
      if (!stopped) await waitOrWake(60_000);
    }
  })();

  let listingTimer = null;
  const scheduleListingRefresh = async () => {
    if (stopped) return;
    try {
      await refreshListings(settings);
    } catch (err) {
      console.warn(`Discover refresh failed (${err.name || "Error"})`);
    }
    if (!stopped) {
      listingTimer = setTimeout(scheduleListingRefresh, 300_000);
    }
  };
  scheduleListingRefresh();

  return () => {
    stopped = true;
    app.locals.wakeSyncSignal = null;
    clearTimeout(syncTimer);
    clearTimeout(listingTimer);
    if (wakeResolve) {
      wakeResolve();
      wakeResolve = null;
    }
  };
}

export function createApp(settings = Settings.fromEnv()) {
  const app = express();
  app.locals.settings = settings;
  app.locals.pool = createPool(settings);
  app.locals.wakeSyncSignal = null;

  auth.configureGoogle(app, settings);

  app.use(cookieParser());
  app.use(express.json({ limit: "2mb" }));

  // Protect /api routes: origin CSRF check + no-store cache header
  app.use("/api", (req, res, next) => {
    const origin = req.get("origin");
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      origin &&
      origin !== settings.origin
    ) {
      return res.status(403).json({ detail: "Use the workspace origin." });
    }
    res.setHeader("Cache-Control", "no-store");
    return next();
  });

  app.use("/api", auth.router);
  app.use("/api", connectionsRouter);
  app.use("/api", apiRouter);

  const dist = path.join(ROOT, "client", "dist");
  if (fs.existsSync(path.join(dist, "index.html"))) {
    app.use(express.static(dist));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(dist, "index.html"));
    });
  }

  // Central error handler matching FastAPI {"detail": ...}
  app.use((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) {
      return res.status(err.status).json({ detail: err.detail });
    }
    if (err?.type === "entity.parse.failed") {
      return res.status(422).json({ detail: "Invalid JSON payload." });
    }
    console.error(err);
    return res.status(500).json({ detail: "Internal server error." });
  });

  return app;
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const settings = Settings.fromEnv();
  const app = createApp(settings);
  if (settings.googleEnabled && settings.secureCookies && settings.pilotEmails.length === 0) {
    console.warn("PILOT_GOOGLE_EMAILS is empty: any Google account allowed by OAuth can sign in.");
  }
  const stopWorkers = startBackgroundWorkers(app);
  const port = Number(process.env.PORT || 8000);

  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`Server listening on http://127.0.0.1:${port}`);
  });

  const shutdown = async () => {
    stopWorkers();
    server.close();
    await app.locals.pool.end();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}