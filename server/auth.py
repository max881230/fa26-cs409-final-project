from hashlib import sha256
from secrets import token_urlsafe
from typing import Annotated
from uuid import uuid4

from authlib.integrations.base_client import OAuthError
from authlib.integrations.starlette_client import OAuth
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from httpx import HTTPError
from joserfc.errors import JoseError
from psycopg import Connection
from psycopg.types.json import Jsonb
from starlette.concurrency import run_in_threadpool
from starlette.middleware.sessions import SessionMiddleware
from starlette.responses import RedirectResponse

from .db import connect
from .demo import PROFILE, seed_demo_workspace
from .google_providers import SCOPES


router = APIRouter(prefix="/api")
SESSION = "cs409_session"
DEMO_COOKIE = "cs409_demo"
DEMO_PATH = "/api/auth/demo"
SESSION_SECONDS = 14 * 24 * 60 * 60
GOOGLE_CALLBACK = "/api/auth/google/callback"
GOOGLE_SCOPES = "openid email profile"


def configure_google(app, settings):
    app.state.google = None
    app.state.google_services = {}
    if settings.google_enabled:
        oauth = OAuth()
        app.state.google = oauth.register(
            name="google", client_id=settings.google_client_id, client_secret=settings.google_client_secret,
            server_metadata_url="https://accounts.google.com/.well-known/openid-configuration",
            client_kwargs={"scope": GOOGLE_SCOPES, "code_challenge_method": "S256"},
        )
        for service, scope in SCOPES.items():
            app.state.google_services[service] = oauth.register(
                name=service, client_id=settings.google_client_id, client_secret=settings.google_client_secret,
                server_metadata_url="https://accounts.google.com/.well-known/openid-configuration",
                client_kwargs={"scope": f"openid {scope}", "code_challenge_method": "S256"},
            )
        app.add_middleware(
            SessionMiddleware, secret_key=settings.oauth_session_secret, session_cookie="cs409_oauth",
            max_age=600, path="/api/auth/google", https_only=settings.secure_cookies,
        )


def database(request: Request):
    with connect(request.app.state.settings) as db:
        yield db


DB = Annotated[Connection, Depends(database, scope="function")]


def token_hash(token):
    return sha256(token.encode()).hexdigest()


def session_user(db, request):
    token = request.cookies.get(SESSION)
    if not token:
        return None
    # Serialize changes for this account and read one coherent workspace between changes.
    return db.execute(
        """SELECT a.id, a.provider, a.name, a.preferences FROM sessions s
           JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = %s AND s.expires_at > now()
           FOR NO KEY UPDATE OF a""",
        (token_hash(token),),
    ).fetchone()


def require_user(request: Request, db: DB):
    user = session_user(db, request)
    if user is None:
        raise HTTPException(401, "Sign in to continue.")
    return user


User = Annotated[dict, Depends(require_user)]


def authenticate_before_sync(request: Request):
    # Release the session's account row lock before sync opens its own connection.
    with connect(request.app.state.settings) as db:
        return require_user(request, db)


SyncUser = Annotated[dict, Depends(authenticate_before_sync)]


def public_user(user):
    if user is None:
        return None
    return {"id": user["id"], "name": user["name"], "demo": user["provider"] == "demo"}


def delete_session(db, request):
    token = request.cookies.get(SESSION)
    if token:
        db.execute("DELETE FROM sessions WHERE token_hash = %s", (token_hash(token),))


def start_session(db, request, response, user):
    delete_session(db, request)
    token = token_urlsafe(32)
    db.execute(
        "INSERT INTO sessions VALUES (%s, %s, now() + make_interval(secs => %s))",
        (token_hash(token), user["id"], SESSION_SECONDS),
    )
    response.set_cookie(
        SESSION, token, max_age=SESSION_SECONDS, httponly=True, samesite="lax",
        secure=request.app.state.settings.secure_cookies,
    )


@router.get("/session")
def get_session(request: Request, db: DB):
    return {"user": public_user(session_user(db, request)), "googleEnabled": request.app.state.settings.google_enabled}


@router.post("/auth/demo")
def sign_in_demo(request: Request, response: Response, db: DB):
    token = request.cookies.get(DEMO_COOKIE) or token_urlsafe(32)
    subject = token_hash(token)
    user = db.execute(
        """INSERT INTO accounts (id, provider, subject, name, preferences)
           VALUES (%s, 'demo', %s, %s, %s) ON CONFLICT (provider, subject) DO NOTHING
           RETURNING id, provider, name, preferences""",
        (uuid4(), subject, PROFILE["name"], Jsonb(PROFILE["preferences"])),
    ).fetchone()
    if user is None:
        user = db.execute(
            "SELECT id, provider, name, preferences FROM accounts WHERE provider = 'demo' AND subject = %s",
            (subject,),
        ).fetchone()
    else:
        seed_demo_workspace(db, user)
    start_session(db, request, response, user)
    response.set_cookie(
        DEMO_COOKIE, token, max_age=90 * 24 * 60 * 60, path=DEMO_PATH,
        httponly=True, samesite="lax", secure=request.app.state.settings.secure_cookies,
    )
    return {"user": public_user(user)}


@router.post("/auth/sign-out", status_code=204)
def sign_out(request: Request, response: Response, db: DB):
    delete_session(db, request)
    response.delete_cookie(SESSION, httponly=True, secure=request.app.state.settings.secure_cookies)


@router.get("/auth/google")
async def sign_in_google(request: Request):
    google = request.app.state.google
    if google is None:
        raise HTTPException(503, "Google sign-in is unavailable.")
    redirect_uri = request.app.state.settings.origin + GOOGLE_CALLBACK
    return await google.authorize_redirect(request, redirect_uri)


def google_session(request, subject, name):
    settings = request.app.state.settings
    response = RedirectResponse(settings.origin + "/", status_code=303)
    with connect(settings) as db:
        user = db.execute(
            """INSERT INTO accounts (id, provider, subject, name) VALUES (%s, 'google', %s, %s)
               ON CONFLICT (provider, subject) DO UPDATE SET name = EXCLUDED.name RETURNING id""",
            (uuid4(), subject, name),
        ).fetchone()
        start_session(db, request, response, user)
    return response


@router.get("/auth/google/callback")
async def google_callback(request: Request):
    google = request.app.state.google
    if google is None:
        raise HTTPException(503, "Google sign-in is unavailable.")
    try:
        token = await google.authorize_access_token(request)
        claims = token.get("userinfo", {})
        subject = claims.get("sub")
        if subject:
            return await run_in_threadpool(google_session, request, subject, claims.get("name") or "Google account")
    except (OAuthError, HTTPError, JoseError):
        pass
    request.session.clear()
    return RedirectResponse(request.app.state.settings.origin + "/?signIn=failed", status_code=303)
