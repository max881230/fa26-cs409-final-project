import { LIVE_LISTING_SOURCE, rankListings } from "./discovery.js";
import { HttpError } from "./httpError.js";

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

export async function getApplication(db, accountId, appId) {
  const { rows } = await db.query(
    `SELECT id, company, role, stage, notes, history, job
     FROM applications
     WHERE account_id = $1 AND id = $2`,
    [accountId, appId]
  );
  if (rows.length === 0) {
    throw new HttpError(404, "Application not found.");
  }
  return rows[0];
}

export async function getListing(db, user, listingId) {
  const source = user.provider === "demo" ? "demo" : LIVE_LISTING_SOURCE;
  const { rows } = await db.query(
    "SELECT details FROM listings WHERE id = $1 AND source = $2",
    [listingId, source]
  );
  if (rows.length === 0) {
    throw new HttpError(404, "Listing not found.");
  }
  return rows[0].details;
}

export async function addApplication(
  db,
  accountId,
  appId,
  company,
  role,
  stage,
  { job = null, notes = "", history = null } = {}
) {
  await db.query(
    `INSERT INTO applications (account_id, id, company, role, stage, job, notes, history)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb)`,
    [
      accountId,
      appId,
      company,
      role,
      stage,
      JSON.stringify(job || {}),
      notes,
      JSON.stringify(history || []),
    ]
  );
}

export function activity(label, source) {
  const now = new Date();
  const month = MONTHS[now.getUTCMonth()];
  const day = String(now.getUTCDate()).padStart(2, "0");
  return { label, source: `${month} ${day} · ${source}` };
}

export async function changeStage(db, accountId, appId, stage, entry) {
  await db.query(
    `UPDATE applications
     SET stage = $1, history = $2::jsonb || history
     WHERE account_id = $3 AND id = $4`,
    [stage, JSON.stringify([entry]), accountId, appId]
  );
}

export async function removeApplication(db, accountId, appId) {
  const removed = await db.query(
    "DELETE FROM applications WHERE account_id = $1 AND id = $2",
    [accountId, appId]
  );
  if (!removed.rowCount) {
    return;
  }

  const { rows: pending } = await db.query(
    `SELECT id, proposal
     FROM email_updates
     WHERE account_id = $1 AND decision IS NULL
       AND (proposal->>'appId' = $2 OR (proposal->'candidateAppIds') ? $2)`,
    [accountId, appId]
  );

  for (const update of pending) {
    const proposal = structuredClone(update.proposal);
    if (proposal.appId === appId) {
      proposal.appId = null;
      if (proposal.event) {
        proposal.event.replacesEventId = null;
      }
    } else if (Array.isArray(proposal.candidateAppIds)) {
      const idx = proposal.candidateAppIds.indexOf(appId);
      if (idx !== -1) {
        proposal.candidateAppIds.splice(idx, 1);
      }
    }
    await db.query(
      "UPDATE email_updates SET proposal = $1::jsonb WHERE account_id = $2 AND id = $3",
      [JSON.stringify(proposal), accountId, update.id]
    );
  }
}

export async function trackListing(db, user, listingId, stage) {
  const job = await getListing(db, user, listingId);
  const accountId = user.id;
  const { rows } = await db.query(
    "SELECT stage FROM applications WHERE account_id = $1 AND id = $2",
    [accountId, listingId]
  );
  const app = rows[0] || null;
  const label = stage === "Saved" ? "Saved for later" : "Application submitted";
  const entry = activity(label, "User confirmed");

  if (app === null) {
    await addApplication(db, accountId, listingId, job.company, job.role, stage, {
      job,
      history: [entry],
    });
  } else if (app.stage === "Saved" && stage === "Applied") {
    await changeStage(db, accountId, listingId, stage, entry);
  }
}

export async function loadTracker(db, accountId) {
  const { rows: appRows } = await db.query(
    `SELECT id, company, role, stage, notes, history, job
     FROM applications
     WHERE account_id = $1
     ORDER BY created_at, id`,
    [accountId]
  );
  const { rows: eventRows } = await db.query(
    "SELECT app_id AS app, details FROM events WHERE account_id = $1 ORDER BY id",
    [accountId]
  );

  const apps = appRows.map(({ job, ...app }) => ({ ...(job || {}), ...app }));
  const events = eventRows.map((event) => ({ app: event.app, ...event.details }));
  return [apps, events];
}

export async function lookupApplications(db, accountId) {
  const [apps, events] = await loadTracker(db, accountId);
  const byApp = Object.fromEntries(apps.map((app) => [app.id, []]));
  for (const { app, ...rest } of events) {
    byApp[app].push(rest);
  }
  return apps.map((app) => ({
    id: app.id,
    company: app.company,
    role: app.role,
    stage: app.stage,
    events: byApp[app.id],
  }));
}

export async function loadWorkspace(db, user) {
  const accountId = user.id;
  const source = user.provider === "demo" ? "demo" : LIVE_LISTING_SOURCE;
  const [apps, events] = await loadTracker(db, accountId);

  const { rows: skipRows } = await db.query(
    "SELECT listing_id FROM skips WHERE account_id = $1 ORDER BY listing_id",
    [accountId]
  );
  const skips = skipRows.map((row) => row.listing_id);

  const { rows: catalogRows } = await db.query(
    `SELECT (SELECT refreshed_at FROM listing_refreshes WHERE source = $1) AS refreshed_at,
            COALESCE(jsonb_agg(details), '[]'::jsonb) AS listings
     FROM listings
     WHERE source = $1 AND (active OR id = ANY($2::text[]))`,
    [source, skips]
  );
  const catalog = catalogRows[0];

  const { rows: updateRows } = await db.query(
    `SELECT id, proposal, decision
     FROM email_updates
     WHERE account_id = $1
     ORDER BY proposal->>'receivedAt' DESC, id`,
    [accountId]
  );

  const updates = updateRows.map((row) => {
    const update = { ...row.proposal, id: row.id, status: "pending" };
    if (row.decision) {
      for (const [key, value] of Object.entries(row.decision)) {
        if (key !== "event") {
          update[key] = value;
        }
      }
      if (update.status === "accepted") {
        update.event = row.decision.event;
      }
    }
    return update;
  });

  return {
    apps,
    events,
    updates,
    preferences: user.preferences,
    skippedJobIds: skips,
    jobs: rankListings(catalog.listings, user.preferences),
    listingsRefreshedAt: catalog.refreshed_at,
  };
}