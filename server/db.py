import os
from dataclasses import dataclass
from pathlib import Path

import psycopg
from dotenv import load_dotenv
from psycopg.rows import dict_row


ROOT = Path(__file__).resolve().parents[1]
load_dotenv(ROOT / ".env")


@dataclass(frozen=True)
class Settings:
    database_url: str
    origin: str = "http://127.0.0.1:8000"
    google_client_id: str = ""
    google_client_secret: str = ""
    oauth_session_secret: str = ""
    openai_api_key: str = ""
    recruiting_model: str = ""
    recruiting_provider: str = "openai"
    lumen_api_key: str = ""
    sync_mode: str = "automatic"

    def __post_init__(self):
        if self.recruiting_provider not in ("openai", "lumen"):
            raise ValueError("RECRUITING_PROVIDER must be openai or lumen.")
        if self.sync_mode not in ("automatic", "manual"):
            raise ValueError("SYNC_MODE must be automatic or manual.")

    @classmethod
    def from_env(cls):
        return cls(
            os.getenv("DATABASE_URL", "postgresql://cs409:local-demo@127.0.0.1:55409/cs409"),
            os.getenv("APP_ORIGIN", "http://127.0.0.1:8000").rstrip("/"),
            os.getenv("GOOGLE_CLIENT_ID", ""),
            os.getenv("GOOGLE_CLIENT_SECRET", ""),
            os.getenv("OAUTH_SESSION_SECRET", ""),
            os.getenv("OPENAI_API_KEY", ""),
            os.getenv("RECRUITING_MODEL", ""),
            os.getenv("RECRUITING_PROVIDER", "openai"),
            os.getenv("LUMEN_API_KEY", ""),
            os.getenv("SYNC_MODE", "automatic"),
        )

    @property
    def recruiting_api_key(self):
        return self.lumen_api_key if self.recruiting_provider == "lumen" else self.openai_api_key

    @property
    def google_enabled(self):
        return bool(self.google_client_id and self.google_client_secret and self.oauth_session_secret)

    @property
    def secure_cookies(self):
        return self.origin.startswith("https://")


def connect(settings):
    return psycopg.connect(settings.database_url, row_factory=dict_row, connect_timeout=5)


def migrate(settings):
    with connect(settings) as db:
        db.execute("SELECT pg_advisory_xact_lock(409001)")
        db.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY)")
        versions = {row["version"] for row in db.execute("SELECT version FROM schema_migrations")}
        for path in sorted(Path(__file__).with_name("migrations").glob("*.sql")):
            if path.name not in versions:
                db.execute(path.read_text())
                db.execute("INSERT INTO schema_migrations VALUES (%s)", (path.name,))
