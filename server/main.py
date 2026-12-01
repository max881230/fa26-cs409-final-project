from fastapi import APIRouter, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from psycopg.types.json import Jsonb

from . import auth
from .auth import DB, User
from .db import ROOT, Settings
from .email_updates import decide_suggestion, record_suggestion
from .models import Decision, EditApplication, Preferences, RecordSuggestion, SkipListing, TrackListing
from .workspace import activity, change_stage, get_application, get_listing, load_workspace, lookup_applications, track_listing


router = APIRouter(prefix="/api")


@router.get("/workspace")
def workspace(db: DB, user: User):
    return load_workspace(db, user)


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


@router.put("/tracker/listings/{listing_id}", status_code=204)
def save_listing(listing_id: str, edit: TrackListing, db: DB, user: User):
    track_listing(db, user, listing_id, edit.stage)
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
def decide_update(update_id: str, decision: Decision, db: DB, user: User):
    return decide_suggestion(db, user["id"], update_id, decision)


@router.get("/{path:path}", include_in_schema=False)
def unknown_api_route(path: str):
    raise HTTPException(404, "API route not found.")


def create_app(settings=None):
    settings = settings or Settings.from_env()
    app = FastAPI(title="Job Application Helper")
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
    app.include_router(router)
    dist = ROOT / "client" / "dist"
    if (dist / "index.html").exists():
        app.mount("/", StaticFiles(directory=dist, html=True))
    return app


app = create_app()
