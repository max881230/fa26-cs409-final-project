import asyncio
import logging
from contextlib import asynccontextmanager, suppress

import psycopg
from httpx import HTTPError
from fastapi import APIRouter, BackgroundTasks, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from psycopg.types.json import Jsonb

from . import auth
from .auth import DB, SyncUser, User
from .db import ROOT, Settings
from .demo import reset_demo_workspace
from .discovery import refresh_listings
from .email_updates import record_suggestion
from .google_connections import router as connections, wake_sync
from .google_sync import decide_and_queue, sync_account, sync_integrations
from .models import Decision, EditApplication, Preferences, RecordSuggestion, SkipListing, TrackListing
from .workspace import (
    activity, change_stage, get_application, get_listing, load_workspace, lookup_applications, remove_application,
    track_listing,
)


router = APIRouter(prefix="/api")


@router.get("/workspace")
def workspace(request: Request, db: DB, user: User):
    return {**load_workspace(db, user), "syncMode": request.app.state.settings.sync_mode}


@router.post("/demo/reset", status_code=204)
def reset_demo(db: DB, user: User):
    if user["provider"] != "demo":
        raise HTTPException(403, "Reset is only available in demo workspaces.")
    reset_demo_workspace(db, user)
    return Response(status_code=204)


@router.get("/applications")
def applications(db: DB, user: User):
    return {"applications": lookup_applications(db, user["id"])}


@router.get("/applications/{app_id}")
def application(app_id: str, db: DB, user: User):
    app = get_application(db, user["id"], app_id)
    return {**app.pop("job"), **app}


@router.patch("/applications/{app_id}", status_code=204)
def edit_application(app_id: str, edit: EditApplication, db: DB, user: User):
    account_id = user["id"]
    app = get_application(db, account_id, app_id)
    if edit.stage and edit.stage != app["stage"]:
        change_stage(db, account_id, app_id, edit.stage, activity(f"Stage changed to {edit.stage}", "Manually updated"))
    if edit.notes is not None:
        db.execute(
            "UPDATE applications SET notes = %s WHERE account_id = %s AND id = %s",
            (edit.notes, account_id, app_id),
        )
    return Response(status_code=204)


@router.delete("/applications/{app_id}", status_code=204)
def delete_application(app_id: str, db: DB, user: User):
    remove_application(db, user["id"], app_id)
    return Response(status_code=204)


@router.put("/tracker/listings/{listing_id}", status_code=204)
def save_listing(listing_id: str, edit: TrackListing, db: DB, user: User):
    track_listing(db, user, listing_id, edit.stage)
    return Response(status_code=204)


@router.post("/listings/refresh", status_code=204)
def refresh_discover(request: Request, user: SyncUser):
    if user["provider"] != "google":
        raise HTTPException(403, "The demo uses a sample job catalog.")
    try:
        refresh_listings(request.app.state.settings)
    except (HTTPError, ValueError, psycopg.Error) as failure:
        logging.getLogger(__name__).warning("Discover refresh failed (%s)", type(failure).__name__)
        raise HTTPException(503, "Could not refresh Discover. Try opening it again.") from failure
    return Response(status_code=204)


@router.put("/skips/{listing_id}", status_code=204)
def set_skip(listing_id: str, edit: SkipListing, db: DB, user: User):
    get_listing(db, user, listing_id)
    if edit.skipped:
        db.execute("INSERT INTO skips VALUES (%s, %s) ON CONFLICT DO NOTHING", (user["id"], listing_id))
    else:
        db.execute("DELETE FROM skips WHERE account_id = %s AND listing_id = %s", (user["id"], listing_id))
    return Response(status_code=204)


@router.put("/preferences")
def set_preferences(preferences: Preferences, db: DB, user: User):
    values = preferences.model_dump(by_alias=True)
    db.execute("UPDATE accounts SET preferences = %s WHERE id = %s", (Jsonb(values), user["id"]))
    return values


@router.post("/email-updates")
def record_update(record: RecordSuggestion, db: DB, user: User):
    return record_suggestion(db, user["id"], record)


@router.post("/email-updates/{update_id}/decision")
def decide_update(update_id: str, decision: Decision, request: Request, tasks: BackgroundTasks, db: DB, user: User):
    result = decide_and_queue(db, user["id"], update_id, decision)
    if result["event"] and user["provider"] == "google":
        settings = request.app.state.settings
        if settings.sync_mode == "manual":
            tasks.add_task(sync_account, settings, user["id"], services=("calendar",))
        else:
            tasks.add_task(wake_sync, request)
    return result


@router.get("/{path:path}", include_in_schema=False)
def unknown_api_route(path: str):
    raise HTTPException(404, "API route not found.")


@asynccontextmanager
async def lifespan(app):
    settings = app.state.settings
    if not settings.google_enabled or settings.sync_mode == "manual":
        yield
        return
    loop = asyncio.get_running_loop()
    wake = asyncio.Event()
    app.state.sync_loop = loop
    app.state.sync_wake = wake

    async def run_sync():
        while True:
            wake.clear()
            try:
                await asyncio.to_thread(sync_integrations, settings)
            except psycopg.Error as error:
                logging.getLogger(__name__).warning("Google integration database unavailable (%s)", type(error).__name__)
            with suppress(TimeoutError):
                await asyncio.wait_for(wake.wait(), timeout=60)

    async def run_listing_refresh():
        while True:
            try:
                await asyncio.to_thread(refresh_listings, settings)
            except (HTTPError, ValueError, psycopg.Error) as error:
                logging.getLogger(__name__).warning("Discover refresh failed (%s)", type(error).__name__)
            await asyncio.sleep(300)

    workers = (asyncio.create_task(run_sync()), asyncio.create_task(run_listing_refresh()))
    try:
        yield
    finally:
        if app.state.sync_loop is loop:
            app.state.sync_loop = None
        for worker in workers:
            worker.cancel()
        with suppress(asyncio.CancelledError):
            await asyncio.gather(*workers)


def create_app(settings=None):
    settings = settings or Settings.from_env()
    app = FastAPI(title="Job Application Helper", lifespan=lifespan)
    app.state.settings = settings
    auth.configure_google(app, settings)

    @app.middleware("http")
    async def protect_api(request: Request, call_next):
        if not request.url.path.startswith("/api/"):
            return await call_next(request)
        origin = request.headers.get("origin")
        if request.method not in {"GET", "HEAD", "OPTIONS"} and origin and origin != settings.origin:
            return JSONResponse({"detail": "Use the workspace origin."}, status_code=403)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    app.include_router(auth.router)
    app.include_router(connections)
    app.include_router(router)
    dist = ROOT / "client" / "dist"
    if (dist / "index.html").exists():
        app.mount("/", StaticFiles(directory=dist, html=True))
    return app


app = create_app()
