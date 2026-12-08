import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

export class Settings {
  constructor({
    databaseUrl,
    origin = "http://127.0.0.1:8000",
    googleClientId = "",
    googleClientSecret = "",
    oauthSessionSecret = "",
    openaiApiKey = "",
    recruitingModel = "",
    recruitingProvider = "openai",
    lumenApiKey = "",
    syncMode = "automatic",
    pilotEmails = [],
  }) {
    if (recruitingProvider !== "openai" && recruitingProvider !== "lumen") {
      throw new Error("RECRUITING_PROVIDER must be openai or lumen.");
    }
    if (syncMode !== "automatic" && syncMode !== "manual") {
      throw new Error("SYNC_MODE must be automatic or manual.");
    }

    this.databaseUrl = databaseUrl;
    this.origin = origin.replace(/\/+$/, "");
    this.googleClientId = googleClientId;
    this.googleClientSecret = googleClientSecret;
    this.oauthSessionSecret = oauthSessionSecret;
    this.openaiApiKey = openaiApiKey;
    this.recruitingModel = recruitingModel;
    this.recruitingProvider = recruitingProvider;
    this.lumenApiKey = lumenApiKey;
    this.syncMode = syncMode;
    // Empty means any Google account that completes OAuth may sign in.
    this.pilotEmails = Object.freeze(
      pilotEmails.map((email) => email.trim().toLowerCase()).filter(Boolean)
    );
    Object.freeze(this);
  }

  static fromEnv() {
    return new Settings({
      databaseUrl:
        process.env.DATABASE_URL ||
        "postgresql://cs409:local-demo@127.0.0.1:55409/cs409",
      origin: (process.env.APP_ORIGIN || "http://127.0.0.1:8000").replace(/\/+$/, ""),
      googleClientId: process.env.GOOGLE_CLIENT_ID || "",
      googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
      oauthSessionSecret: process.env.OAUTH_SESSION_SECRET || "",
      openaiApiKey: process.env.OPENAI_API_KEY || "",
      recruitingModel: process.env.RECRUITING_MODEL || "",
      recruitingProvider: process.env.RECRUITING_PROVIDER || "openai",
      lumenApiKey: process.env.LUMEN_API_KEY || "",
      syncMode: process.env.SYNC_MODE || "automatic",
      pilotEmails: (process.env.PILOT_GOOGLE_EMAILS || "").split(","),
    });
  }

  get recruitingApiKey() {
    return this.recruitingProvider === "lumen" ? this.lumenApiKey : this.openaiApiKey;
  }

  get googleEnabled() {
    return Boolean(
      this.googleClientId && this.googleClientSecret && this.oauthSessionSecret
    );
  }

  allowsGoogleSignIn(claims) {
    if (this.pilotEmails.length === 0) return true;
    return (
      claims.email_verified === true &&
      typeof claims.email === "string" &&
      this.pilotEmails.includes(claims.email.toLowerCase())
    );
  }

  get secureCookies() {
    return this.origin.startsWith("https://");
  }
}

export function createPool(settings) {
  return new Pool({
    connectionString: settings.databaseUrl,
    connectionTimeoutMillis: 5000,
  });
}

export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback errors after a failed connection/query
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function migrate(settings) {
  const pool = createPool(settings);
  try {
    await withTransaction(pool, async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(409001)");
      await db.query(
        "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY)"
      );
      const { rows } = await db.query("SELECT version FROM schema_migrations");
      const versions = new Set(rows.map((row) => row.version));

      const migrationsDir = path.join(__dirname, "migrations");
      const files = fs
        .readdirSync(migrationsDir)
        .filter((name) => name.endsWith(".sql"))
        .sort();

      for (const file of files) {
        if (!versions.has(file)) {
          const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
          await db.query(sql);
          await db.query("INSERT INTO schema_migrations VALUES ($1)", [file]);
        }
      }
    });
  } finally {
    await pool.end();
  }
}