from fastapi import APIRouter, BackgroundTasks, HTTPException, Request, Response
from pydantic import StrictBool
from starlette.responses import RedirectResponse

from authlib.integrations.base_client import OAuthError
from httpx import HTTPError
from joserfc.errors import JoseError

from .auth import DB, User
from .google_providers import SCOPES, token_cipher
from .models import Payload


router = APIRouter(prefix="/api")
CONNECT = "/auth/google/connect/"


class GmailPreference(Payload):
    auto_confirm: StrictBool


def google_user(user):
    if user["provider"] != "google":
        raise HTTPException(403, "Sign in with Google to connect an account.")
    return user["id"]


def google_client(request, service):
    if service not in SCOPES:
        raise HTTPException(404, "Integration not found.")
    client = request.app.state.google_services.get(service)
    if client is None:
        raise HTTPException(503, "Google connections are unavailable.")
    return client


def wake_sync(request):
    loop = getattr(request.app.state, "sync_loop", None)
    if loop:
        loop.call_soon_threadsafe(request.app.state.sync_wake.set)


@router.get("/integrations")
def status(request: Request, db: DB, user: User):
    account_id = google_user(user)
    row = db.execute(
        "SELECT * FROM google_integrations WHERE account_id = %s", (account_id,),
    ).fetchone() or {}
    queued = db.execute(
        "SELECT count(*) AS total FROM calendar_sync WHERE account_id = %s AND synced_revision < revision",
        (account_id,),
    ).fetchone()["total"]
    settings = request.app.state.settings
    return {
        "googleEnabled": settings.google_enabled, "modelEnabled": bool(settings.recruiting_api_key),
        "modelProvider": settings.recruiting_provider,
        "gmailConnected": bool(row.get("gmail_refresh")), "calendarConnected": bool(row.get("calendar_refresh")),
        "autoConfirm": row.get("auto_confirm", False), "calendarPending": queued,
        "gmailError": row.get("gmail_error"), "calendarError": row.get("calendar_error"),
    }


@router.put("/integrations/gmail", status_code=204)
def preference(edit: GmailPreference, db: DB, user: User):
    account_id = google_user(user)
    db.execute(
        """INSERT INTO google_integrations (account_id, auto_confirm) VALUES (%s, %s)
           ON CONFLICT (account_id) DO UPDATE SET auto_confirm = EXCLUDED.auto_confirm""",
        (account_id, edit.auto_confirm),
    )
    return Response(status_code=204)


@router.delete("/integrations/{service}", status_code=204)
def disconnect(service: str, db: DB, user: User):
    account_id = google_user(user)
    if service not in SCOPES:
        raise HTTPException(404, "Integration not found.")
    db.execute(
        f"UPDATE google_integrations SET {service}_refresh = NULL, {service}_error = NULL WHERE account_id = %s",
        (account_id,),
    )
    return Response(status_code=204)


@router.post("/integrations/retry", status_code=204)
def retry(request: Request, user: User):
    google_user(user)
    wake_sync(request)
    return Response(status_code=204)


@router.get("/email-updates/{update_id}/source")
def source_message(update_id: str, db: DB, user: User):
    account_id = google_user(user)
    row = db.execute(
        """SELECT m.payload FROM email_updates u JOIN gmail_messages m ON m.account_id = u.account_id
           AND m.id = u.proposal->'source'->>'messageId'
           WHERE u.account_id = %s AND u.id = %s AND m.payload IS NOT NULL""",
        (account_id, update_id),
    ).fetchone()
    if row is None:
        raise HTTPException(404, "Imported message not found.")
    return row["payload"]


@router.get(CONNECT + "{service}")
async def start_connection(service: str, request: Request, db: DB, user: User):
    account_id = google_user(user)
    google = google_client(request, service)
    settings = request.app.state.settings
    if service == "gmail" and not settings.recruiting_api_key:
        raise HTTPException(503, "Recruiting email extraction is unavailable.")
    subject = db.execute("SELECT subject FROM accounts WHERE id = %s", (account_id,)).fetchone()["subject"]
    request.session[f"connect_{service}"] = str(account_id)
    return await google.authorize_redirect(
        request, settings.origin + "/api" + CONNECT + service + "/callback",
        access_type="offline", prompt="consent", login_hint=subject,
    )


@router.get(CONNECT + "{service}/callback")
async def finish_connection(service: str, request: Request, tasks: BackgroundTasks, db: DB, user: User):
    account_id = google_user(user)
    google = google_client(request, service)
    settings = request.app.state.settings
    expected = request.session.pop(f"connect_{service}", None)
    if expected != str(account_id):
        raise HTTPException(400, "Restart the Google connection from this workspace.")
    subject = db.execute("SELECT subject FROM accounts WHERE id = %s", (account_id,)).fetchone()["subject"]
    try:
        token = await google.authorize_access_token(request)
        same_user = token.get("userinfo", {}).get("sub") == subject
        if same_user and SCOPES[service] in (token.get("scope") or "").split() and token.get("refresh_token"):
            secret = token_cipher(settings).encrypt(token["refresh_token"].encode())
            db.execute(
                f"""INSERT INTO google_integrations (account_id, {service}_refresh) VALUES (%s, %s)
                    ON CONFLICT (account_id) DO UPDATE SET
                    {service}_refresh = EXCLUDED.{service}_refresh, {service}_error = NULL""",
                (account_id, secret),
            )
            tasks.add_task(wake_sync, request)
            return RedirectResponse(settings.origin + "/?connection=" + service, status_code=303)
    except (OAuthError, HTTPError, JoseError):
        pass
    return RedirectResponse(settings.origin + "/?connection=" + service + "-failed", status_code=303)
