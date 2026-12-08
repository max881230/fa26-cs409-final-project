import { HttpError } from "./httpError.js";
import {
  activity,
  addApplication,
  changeStage,
  getApplication,
} from "./workspace.js";

async function replacement(db, accountId, appId, eventId, kind) {
  const { rows } = await db.query(
    "SELECT details FROM events WHERE account_id = $1 AND app_id = $2 AND id = $3",
    [accountId, appId, eventId]
  );
  if (rows.length === 0) {
    throw new HttpError(
      404,
      "Replacement event not found on the selected application."
    );
  }
  if (rows[0].details.kind !== kind) {
    throw new HttpError(422, "Replacement event must be the same kind.");
  }
  return rows[0].details;
}

export async function recordSuggestion(db, accountId, record) {
  const updateId = `gmail:${record.source.mailboxId}:${record.source.messageId}`;
  const { rows: prevRows } = await db.query(
    "SELECT decision FROM email_updates WHERE account_id = $1 AND id = $2",
    [accountId, updateId]
  );
  if (prevRows.length > 0) {
    return {
      id: updateId,
      status: prevRows[0].decision?.status ?? "pending",
    };
  }

  const ids = record.appId ? [record.appId] : record.candidateAppIds || [];
  if (ids.length > 0) {
    const { rows } = await db.query(
      "SELECT count(*) AS count FROM applications WHERE account_id = $1 AND id = ANY($2::text[])",
      [accountId, ids]
    );
    if (Number(rows[0].count) !== ids.length) {
      throw new HttpError(404, "Application not found.");
    }
  }

  if (record.event && record.event.replacesEventId) {
    await replacement(
      db,
      accountId,
      record.appId,
      record.event.replacesEventId,
      record.event.kind
    );
  }

  await db.query(
    "INSERT INTO email_updates (account_id, id, proposal) VALUES ($1, $2, $3::jsonb)",
    [accountId, updateId, JSON.stringify(record)]
  );
  return { id: updateId, status: "pending" };
}

async function createApplicationFromUpdate(
  db,
  accountId,
  updateId,
  application,
  stage
) {
  const { rows: existing } = await db.query(
    `SELECT id FROM applications
     WHERE account_id = $1
       AND lower(btrim(company)) = lower(btrim($2))
       AND lower(btrim(role)) = lower(btrim($3))
     ORDER BY created_at, id`,
    [accountId, application.company, application.role]
  );
  if (existing.length > 0) {
    throw new HttpError(409, {
      message: "This role is already tracked. Select an existing application.",
      applicationIds: existing.map((app) => app.id),
    });
  }
  const appId = `app:${updateId}`;
  await addApplication(
    db,
    accountId,
    appId,
    application.company,
    application.role,
    stage
  );
  return appId;
}

async function applyEvent(db, accountId, appId, updateId, proposed, decision) {
  if (!proposed) {
    if (decision.when !== null && decision.when !== undefined) {
      throw new HttpError(422, "This suggestion has no proposed event.");
    }
    if (decision.replacesEventId) {
      throw new HttpError(422, "This suggestion has no proposed event.");
    }
    return null;
  }

  const when = decision.when ?? proposed.when;
  if (!when || (proposed.kind === "Interview" && !("startsAt" in when))) {
    throw new HttpError(422, "Confirm a valid event schedule.");
  }

  let previous = null;
  if (proposed.action === "replace") {
    const targetId = decision.replacesEventId || proposed.replacesEventId;
    if (!targetId) {
      throw new HttpError(422, "Select the original event.");
    }
    previous = await replacement(db, accountId, appId, targetId, proposed.kind);
  } else if (decision.replacesEventId) {
    throw new HttpError(422, "A new event has no replacement target.");
  }

  const event = {
    id: previous ? previous.id : `event:${updateId}`,
    kind: proposed.kind,
    title: proposed.title,
    when,
    url: proposed.url || (previous ? previous.url : null),
  };

  if (previous) {
    await db.query(
      "UPDATE events SET details = $1::jsonb WHERE account_id = $2 AND app_id = $3 AND id = $4",
      [JSON.stringify(event), accountId, appId, event.id]
    );
  } else {
    await db.query(
      "INSERT INTO events (account_id, app_id, id, details) VALUES ($1, $2, $3, $4::jsonb)",
      [accountId, appId, event.id, JSON.stringify(event)]
    );
  }
  return event;
}

export async function decideSuggestion(db, accountId, updateId, decision) {
  // The request holds the account lock through commit, including the duplicate-receipt check.
  const { rows } = await db.query(
    "SELECT proposal, decision FROM email_updates WHERE account_id = $1 AND id = $2",
    [accountId, updateId]
  );
  if (rows.length === 0) {
    throw new HttpError(404, "Suggestion not found.");
  }
  if (rows[0].decision !== null) {
    return rows[0].decision;
  }

  const proposal = rows[0].proposal;
  let appId = proposal.appId;
  let event = null;

  if (decision.status === "accepted") {
    let newApplication = decision.manualApplication ?? null;
    if (decision.createApplication) {
      newApplication = proposal.newApplication ?? null;
      if (!newApplication) {
        throw new HttpError(422, "This suggestion has no proposed application.");
      }
    }

    const proposedEvent = proposal.event;
    if (newApplication) {
      if (proposedEvent && proposedEvent.action === "replace") {
        throw new HttpError(
          422,
          "Select an existing application and original event for a reschedule."
        );
      }
      appId = await createApplicationFromUpdate(
        db,
        accountId,
        updateId,
        newApplication,
        decision.stage
      );
    } else {
      appId = decision.appId || appId;
      if (!appId) {
        throw new HttpError(422, "Select the matched application.");
      }
      await getApplication(db, accountId, appId);
    }

    event = await applyEvent(
      db,
      accountId,
      appId,
      updateId,
      proposedEvent,
      decision
    );
    await changeStage(
      db,
      accountId,
      appId,
      decision.stage,
      activity(
        `${proposal.title} · Stage confirmed: ${decision.stage}`,
        "Email update confirmed"
      )
    );
  }

  const result = {
    id: updateId,
    status: decision.status,
    appId,
    confirmedStage: decision.stage,
    event,
  };
  await db.query(
    "UPDATE email_updates SET decision = $1::jsonb WHERE account_id = $2 AND id = $3",
    [JSON.stringify(result), accountId, updateId]
  );
  return result;
}