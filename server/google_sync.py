import logging
import re
from email.utils import parseaddr

import httpx
from cryptography.fernet import InvalidToken
from psycopg.types.json import Jsonb

from .db import connect
from .email_updates import decide_suggestion, record_suggestion
from .google_providers import Calendar, Gmail, access_token
from .models import MAX_NAME_LENGTH, Decision, RecordSuggestion
from .recruiting_email import record_message
from .recruiting_model import RecruitingModel
from .workspace import lookup_applications


LOG = logging.getLogger(__name__)
RECRUITING = re.compile(
    r"\b(application|apply|applied|applying|interview|assessment|offer|recruit\w*|candidate|candidacy"
    r"|hiring|phone screen|coding challenge|next steps)\b", re.I,
)
JOB_ALERT = re.compile(r"\bjob[\s-]+alerts?\b", re.I)
STAGE_ACTIONS = {
    "Saved": {"Applied", "Interviewing", "Offered", "Rejected"},
    "Applied": {"Applied", "Interviewing", "Offered", "Rejected"},
    "Interviewing": {"Interviewing", "Offered", "Rejected"},
    "Offered": {"Offered"},
}
MANUAL_REVIEW = {"title": "Recruiting message needs review"}


def decide_and_queue(db, account_id, update_id, decision):
    pending = db.execute(
        "SELECT decision IS NULL AS pending FROM email_updates WHERE account_id = %s AND id = %s",
        (account_id, update_id),
    ).fetchone()
    result = decide_suggestion(db, account_id, update_id, decision)
    if pending["pending"] and result["event"]:
        db.execute(
            """INSERT INTO calendar_sync (account_id, event_id) VALUES (%s, %s)
               ON CONFLICT (account_id, event_id) DO UPDATE SET revision = calendar_sync.revision + 1""",
            (account_id, result["event"]["id"]),
        )
    return result


class DatabaseOperations:
    def __init__(self, db, account_id):
        self.db = db
        self.account_id = account_id
        self.applications = lookup_applications(db, account_id)
        self.created = False

    def list_applications(self):
        return {"applications": self.applications}

    def record_suggestion(self, suggestion):
        # Limit the review summary while keeping the full sender in the source message.
        record = RecordSuggestion.model_validate({**suggestion, "from": suggestion["from"][:MAX_NAME_LENGTH]})
        update_id = f"gmail:{record.source.mailbox_id}:{record.source.message_id}"
        self.created = self.db.execute(
            "SELECT 1 FROM email_updates WHERE account_id = %s AND id = %s",
            (self.account_id, update_id),
        ).fetchone() is None
        return record_suggestion(self.db, self.account_id, record)


def auto_stage(outcome, message, applications):
    record = outcome["suggestion"]
    if outcome["recorded"]["status"] != "pending" or not record["appId"]:
        return None
    stage, event = record["suggestedStage"], record["event"]
    if event and (event["when"] is None or (event["action"] == "replace" and not event["replacesEventId"])):
        return None
    app = next(app for app in applications if app["id"] == record["appId"])
    if stage not in STAGE_ACTIONS.get(app["stage"], ()):
        return None
    # Exact application matches also require the company and role to appear in the email.
    source = " ".join(f"{message['from']} {message['subject']} {message['body']}".casefold().split())
    for value in (app["company"], app["role"]):
        name = re.escape(" ".join(value.casefold().split()))
        if not re.search(rf"(?<!\w){name}(?!\w)", source):
            return None
    return stage


def active_connection(db, account_id, service, token):
    # Use the same per-account transaction lock as the session dependency.
    db.execute("SELECT id FROM accounts WHERE id = %s FOR NO KEY UPDATE", (account_id,))
    row = db.execute("SELECT * FROM google_integrations WHERE account_id = %s", (account_id,)).fetchone()
    return row if row and row[f"{service}_refresh"] == token else None


def is_linkedin_job_alert(message):
    name, address = parseaddr(message["from"])
    domain = address.rpartition("@")[2].casefold()
    return (domain == "linkedin.com" or domain.endswith(".linkedin.com")) and bool(
        JOB_ALERT.search(name) or JOB_ALERT.search(message["subject"])
    )


def import_gmail(db, account, gmail, extract):
    account_id = account["account_id"]
    token = account["gmail_refresh"]
    cursor, ids = gmail.discover(account["gmail_cursor"])
    with db.transaction():
        if not active_connection(db, account_id, "gmail", token):
            return False
        with db.cursor() as cur:
            cur.executemany(
                "INSERT INTO gmail_messages (account_id, id) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                [(account_id, message_id) for message_id in dict.fromkeys(ids)],
            )
        db.execute("UPDATE google_integrations SET gmail_cursor = %s WHERE account_id = %s", (cursor, account_id))

    # Fetch message dates first. Gmail list ordering is unsuitable for applying reschedules.
    missing = db.execute(
        """SELECT id FROM gmail_messages WHERE account_id = %s AND NOT processed
           AND payload IS NULL ORDER BY id LIMIT 100""",
        (account_id,),
    ).fetchall()
    for row in missing:
        message = gmail.message(row["id"])
        if message and not RECRUITING.search(f"{message['subject']}\n{message['body'][:16000]}"):
            message = None
        with db.transaction():
            if not active_connection(db, account_id, "gmail", token):
                return False
            db.execute(
                "UPDATE gmail_messages SET payload = %s, processed = %s WHERE account_id = %s AND id = %s",
                (Jsonb(message) if message else None, message is None, account_id, row["id"]),
            )
    if len(missing) == 100:
        return True

    pending = db.execute(
        """SELECT id, payload FROM gmail_messages WHERE account_id = %s AND NOT processed
           ORDER BY (payload->>'receivedAt')::timestamptz, id LIMIT 20""",
        (account_id,),
    ).fetchall()
    for row in pending:
        message = row["payload"]
        extraction = None
        if not is_linkedin_job_alert(message):
            try:
                extraction = extract({
                    "from": message["from"], "subject": message["subject"],
                    "receivedAt": message["receivedAt"], "body": message["body"][:16000],
                })
            except ValueError:
                extraction = MANUAL_REVIEW
        with db.transaction():
            settings = active_connection(db, account_id, "gmail", token)
            if not settings:
                return False
            if extraction is not None:
                operations = DatabaseOperations(db, account_id)
                try:
                    outcome = record_message(account["subject"], message, lambda _: extraction, operations)
                except ValueError:
                    outcome = record_message(account["subject"], message, lambda _: MANUAL_REVIEW, operations)
                stage = None
                if operations.created and settings["auto_confirm"]:
                    stage = auto_stage(outcome, message, operations.applications)
                if stage:
                    decide_and_queue(
                        db, account_id, outcome["recorded"]["id"], Decision(status="accepted", stage=stage),
                    )
            db.execute(
                "UPDATE gmail_messages SET processed = true, payload = %s WHERE account_id = %s AND id = %s",
                (Jsonb(message) if extraction is not None else None, account_id, row["id"]),
            )
    return True


def export_calendar(db, account, calendar):
    account_id = account["account_id"]
    rows = db.execute(
        """SELECT q.event_id, q.external_id, q.revision, e.details, a.company
           FROM calendar_sync q JOIN events e ON (e.account_id, e.id) = (q.account_id, q.event_id)
           JOIN applications a ON (a.account_id, a.id) = (e.account_id, e.app_id)
           WHERE q.account_id = %s AND q.synced_revision < q.revision ORDER BY q.event_id LIMIT 25""",
        (account_id,),
    ).fetchall()
    failed = False
    for row in rows:
        try:
            external_id = calendar.sync(account_id, row["details"], row["company"], row["external_id"])
        except httpx.HTTPError:
            failed = True
            continue
        with db.transaction():
            if not active_connection(db, account_id, "calendar", account["calendar_refresh"]):
                return False
            db.execute(
                """UPDATE calendar_sync SET external_id = %s, synced_revision = %s
                   WHERE account_id = %s AND event_id = %s""",
                (external_id, row["revision"], account_id, row["event_id"]),
            )
    return failed


def sync_account(settings, account_id, *, services=("gmail", "calendar"), transport=None):
    with connect(settings) as db:
        db.autocommit = True
        if not db.execute(
            "SELECT pg_try_advisory_lock(hashtextextended(%s, 409)) AS acquired", (str(account_id),),
        ).fetchone()["acquired"]:
            return False
        account = db.execute(
            """SELECT g.*, a.subject FROM google_integrations g JOIN accounts a ON a.id = g.account_id
               WHERE g.account_id = %s AND a.provider = 'google'""",
            (account_id,),
        ).fetchone()
        if account is None:
            return True

        with httpx.Client(timeout=15, transport=transport) as http:
            for service in services:
                encrypted = account[f"{service}_refresh"]
                if not encrypted or (service == "gmail" and not settings.recruiting_api_key):
                    continue
                if service == "calendar" and not db.execute(
                    """SELECT 1 FROM calendar_sync WHERE account_id = %s
                       AND synced_revision < revision LIMIT 1""", (account_id,),
                ).fetchone():
                    continue
                error = None
                gmail_succeeded = False
                try:
                    token = access_token(http, settings, encrypted)
                    if service == "gmail":
                        gmail_succeeded = import_gmail(db, account, Gmail(http, token), RecruitingModel(http, settings))
                    elif export_calendar(db, account, Calendar(http, token)):
                        error = ("Google Calendar sync failed. Choose Retry sync to try again."
                                 if settings.sync_mode == "manual"
                                 else "Google Calendar sync failed. It will retry automatically.")
                except (httpx.HTTPError, InvalidToken, ValueError, KeyError) as failure:
                    LOG.info("%s sync failed (%s)", service, type(failure).__name__)
                    error = f"{'Gmail' if service == 'gmail' else 'Google Calendar'} sync failed. Reconnect if it persists."
                if gmail_succeeded:
                    db.execute(
                        """UPDATE google_integrations SET gmail_last_synced_at = clock_timestamp(),
                           gmail_error = NULL WHERE account_id = %s AND gmail_refresh = %s""",
                        (account_id, encrypted),
                    )
                else:
                    db.execute(
                        f"""UPDATE google_integrations SET {service}_error = %s
                           WHERE account_id = %s AND {service}_refresh = %s""",
                        (error, account_id, encrypted),
                    )
    return True


def sync_integrations(settings, transport=None):
    with connect(settings) as db:
        accounts = db.execute(
            """SELECT g.account_id FROM google_integrations g
               WHERE g.gmail_refresh IS NOT NULL OR
                 (g.calendar_refresh IS NOT NULL AND EXISTS (
                    SELECT 1 FROM calendar_sync q
                    WHERE q.account_id = g.account_id AND q.synced_revision < q.revision))"""
        ).fetchall()

    for row in accounts:
        sync_account(settings, row["account_id"], transport=transport)
