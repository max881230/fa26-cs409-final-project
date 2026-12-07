from datetime import datetime, timezone

from fastapi import HTTPException
from psycopg.types.json import Jsonb

from .discovery import LIVE_LISTING_SOURCE, rank_listings


def get_application(db, account_id, app_id):
    app = db.execute(
        """SELECT id, company, role, stage, notes, history, job FROM applications
           WHERE account_id = %s AND id = %s""",
        (account_id, app_id),
    ).fetchone()
    if app is None:
        raise HTTPException(404, "Application not found.")
    return app


def get_listing(db, user, listing_id):
    source = "demo" if user["provider"] == "demo" else LIVE_LISTING_SOURCE
    row = db.execute(
        "SELECT details FROM listings WHERE id = %s AND source = %s",
        (listing_id, source),
    ).fetchone()
    if row is None:
        raise HTTPException(404, "Listing not found.")
    return row["details"]


def add_application(db, account_id, app_id, company, role, stage, *, job=None, notes="", history=None):
    db.execute(
        """INSERT INTO applications (account_id, id, company, role, stage, job, notes, history)
           VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
        (account_id, app_id, company, role, stage, Jsonb(job or {}), notes, Jsonb(history or [])),
    )


def activity(label, source):
    today = datetime.now(timezone.utc).strftime("%b %d")
    return {"label": label, "source": f"{today} · {source}"}


def change_stage(db, account_id, app_id, stage, entry):
    db.execute(
        """UPDATE applications SET stage = %s, history = %s || history
           WHERE account_id = %s AND id = %s""",
        (stage, Jsonb([entry]), account_id, app_id),
    )


def remove_application(db, account_id, app_id):
    removed = db.execute(
        "DELETE FROM applications WHERE account_id = %s AND id = %s",
        (account_id, app_id),
    )
    if not removed.rowcount:
        return

    pending = db.execute(
        """SELECT id, proposal FROM email_updates WHERE account_id = %s AND decision IS NULL
           AND (proposal->>'appId' = %s OR (proposal->'candidateAppIds') ? %s)""",
        (account_id, app_id, app_id),
    ).fetchall()
    for update in pending:
        proposal = update["proposal"]
        if proposal["appId"] == app_id:
            proposal["appId"] = None
            if proposal["event"]:
                proposal["event"]["replacesEventId"] = None
        else:
            proposal["candidateAppIds"].remove(app_id)
        db.execute(
            "UPDATE email_updates SET proposal = %s WHERE account_id = %s AND id = %s",
            (Jsonb(proposal), account_id, update["id"]),
        )


def track_listing(db, user, listing_id, stage):
    job = get_listing(db, user, listing_id)
    account_id = user["id"]
    app = db.execute(
        "SELECT stage FROM applications WHERE account_id = %s AND id = %s",
        (account_id, listing_id),
    ).fetchone()
    label = "Saved for later" if stage == "Saved" else "Application submitted"
    entry = activity(label, "User confirmed")
    if app is None:
        add_application(db, account_id, listing_id, job["company"], job["role"], stage, job=job, history=[entry])
    elif app["stage"] == "Saved" and stage == "Applied":
        change_stage(db, account_id, listing_id, stage, entry)


def load_tracker(db, account_id):
    apps = db.execute(
        """SELECT id, company, role, stage, notes, history, job FROM applications
           WHERE account_id = %s ORDER BY created_at, id""",
        (account_id,),
    ).fetchall()
    events = db.execute(
        "SELECT app_id AS app, details FROM events WHERE account_id = %s ORDER BY id",
        (account_id,),
    ).fetchall()
    return (
        [{**app.pop("job"), **app} for app in apps],
        [{"app": event["app"], **event["details"]} for event in events],
    )


def lookup_applications(db, account_id):
    apps, events = load_tracker(db, account_id)
    by_app = {app["id"]: [] for app in apps}
    for event in events:
        by_app[event.pop("app")].append(event)
    return [
        {"id": app["id"], "company": app["company"], "role": app["role"], "stage": app["stage"], "events": by_app[app["id"]]}
        for app in apps
    ]


def load_workspace(db, user):
    account_id = user["id"]
    source = "demo" if user["provider"] == "demo" else LIVE_LISTING_SOURCE
    apps, events = load_tracker(db, account_id)
    skips = [
        row["listing_id"]
        for row in db.execute("SELECT listing_id FROM skips WHERE account_id = %s ORDER BY listing_id", (account_id,))
    ]
    catalog = db.execute(
        """SELECT (SELECT refreshed_at FROM listing_refreshes WHERE source = %s) AS refreshed_at,
                  COALESCE(jsonb_agg(details), '[]'::jsonb) AS listings
           FROM listings WHERE source = %s AND (active OR id = ANY(%s::text[]))""",
        (source, source, skips),
    ).fetchone()
    updates = []
    for row in db.execute(
        """SELECT id, proposal, decision FROM email_updates WHERE account_id = %s
           ORDER BY proposal->>'receivedAt' DESC, id""",
        (account_id,),
    ):
        update = {**row["proposal"], "id": row["id"], "status": "pending"}
        if row["decision"]:
            update.update({key: value for key, value in row["decision"].items() if key != "event"})
            if update["status"] == "accepted":
                update["event"] = row["decision"]["event"]
        updates.append(update)
    return {
        "apps": apps, "events": events, "updates": updates, "preferences": user["preferences"],
        "skippedJobIds": skips, "jobs": rank_listings(catalog["listings"], user["preferences"]),
        "listingsRefreshedAt": catalog["refreshed_at"],
    }
