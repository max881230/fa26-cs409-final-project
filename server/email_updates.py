from fastapi import HTTPException
from psycopg.types.json import Jsonb

from .workspace import activity, add_application, change_stage, get_application


def replacement(db, account_id, app_id, event_id, kind):
    row = db.execute(
        "SELECT details FROM events WHERE account_id = %s AND app_id = %s AND id = %s",
        (account_id, app_id, event_id),
    ).fetchone()
    if row is None:
        raise HTTPException(404, "Replacement event not found on the selected application.")
    if row["details"]["kind"] != kind:
        raise HTTPException(422, "Replacement event must be the same kind.")
    return row["details"]


def record_suggestion(db, account_id, record):
    update_id = f"gmail:{record.source.mailbox_id}:{record.source.message_id}"
    previous = db.execute(
        "SELECT decision FROM email_updates WHERE account_id = %s AND id = %s",
        (account_id, update_id),
    ).fetchone()
    if previous is not None:
        return {"id": update_id, "status": (previous["decision"] or {}).get("status", "pending")}

    ids = [record.app_id] if record.app_id else record.candidate_app_ids
    if ids:
        count = db.execute(
            "SELECT count(*) AS count FROM applications WHERE account_id = %s AND id = ANY(%s)",
            (account_id, ids),
        ).fetchone()["count"]
        if count != len(ids):
            raise HTTPException(404, "Application not found.")
    if record.event and record.event.replaces_event_id:
        replacement(db, account_id, record.app_id, record.event.replaces_event_id, record.event.kind)
    db.execute(
        "INSERT INTO email_updates (account_id, id, proposal) VALUES (%s, %s, %s)",
        (account_id, update_id, Jsonb(record.wire())),
    )
    return {"id": update_id, "status": "pending"}


def create_application_from_update(db, account_id, update_id, application, stage):
    existing = db.execute(
        """SELECT id FROM applications WHERE account_id = %s
           AND lower(btrim(company)) = lower(btrim(%s)) AND lower(btrim(role)) = lower(btrim(%s))
           ORDER BY created_at, id""",
        (account_id, application["company"], application["role"]),
    ).fetchall()
    if existing:
        raise HTTPException(409, {
            "message": "This role is already tracked. Select an existing application.",
            "applicationIds": [app["id"] for app in existing],
        })
    app_id = f"app:{update_id}"
    add_application(db, account_id, app_id, application["company"], application["role"], stage)
    return app_id


def apply_event(db, account_id, app_id, update_id, proposed, decision):
    if proposed is None:
        if decision.when is not None or decision.replaces_event_id:
            raise HTTPException(422, "This suggestion has no proposed event.")
        return None

    when = decision.when.wire() if decision.when else proposed["when"]
    if when is None or (proposed["kind"] == "Interview" and "startsAt" not in when):
        raise HTTPException(422, "Confirm a valid event schedule.")
    previous = None
    if proposed["action"] == "replace":
        target_id = decision.replaces_event_id or proposed["replacesEventId"]
        if not target_id:
            raise HTTPException(422, "Select the original event.")
        previous = replacement(db, account_id, app_id, target_id, proposed["kind"])
    elif decision.replaces_event_id:
        raise HTTPException(422, "A new event has no replacement target.")

    event = {
        "id": previous["id"] if previous else f"event:{update_id}",
        "kind": proposed["kind"], "title": proposed["title"], "when": when,
        "url": proposed["url"] or (previous["url"] if previous else None),
    }
    if previous:
        db.execute(
            "UPDATE events SET details = %s WHERE account_id = %s AND app_id = %s AND id = %s",
            (Jsonb(event), account_id, app_id, event["id"]),
        )
    else:
        db.execute(
            "INSERT INTO events (account_id, app_id, id, details) VALUES (%s, %s, %s, %s)",
            (account_id, app_id, event["id"], Jsonb(event)),
        )
    return event


def decide_suggestion(db, account_id, update_id, decision):
    # The request holds the account lock through commit, including the duplicate-receipt check.
    row = db.execute(
        "SELECT proposal, decision FROM email_updates WHERE account_id = %s AND id = %s",
        (account_id, update_id),
    ).fetchone()
    if row is None:
        raise HTTPException(404, "Suggestion not found.")
    if row["decision"] is not None:
        return row["decision"]

    proposal = row["proposal"]
    app_id = proposal["appId"]
    event = None
    if decision.status == "accepted":
        new_application = decision.manual_application.wire() if decision.manual_application else None
        if decision.create_application:
            new_application = proposal.get("newApplication")
            if not new_application:
                raise HTTPException(422, "This suggestion has no proposed application.")
        proposed_event = proposal["event"]
        if new_application:
            if proposed_event and proposed_event["action"] == "replace":
                raise HTTPException(422, "Select an existing application and original event for a reschedule.")
            app_id = create_application_from_update(db, account_id, update_id, new_application, decision.stage)
        else:
            app_id = decision.app_id or app_id
            if app_id is None:
                raise HTTPException(422, "Select the matched application.")
            get_application(db, account_id, app_id)
        event = apply_event(db, account_id, app_id, update_id, proposed_event, decision)
        change_stage(
            db, account_id, app_id, decision.stage,
            activity(f"{proposal['title']} · Stage confirmed: {decision.stage}", "Email update confirmed"),
        )

    result = {"id": update_id, "status": decision.status, "appId": app_id, "confirmedStage": decision.stage, "event": event}
    db.execute(
        "UPDATE email_updates SET decision = %s WHERE account_id = %s AND id = %s",
        (Jsonb(result), account_id, update_id),
    )
    return result
