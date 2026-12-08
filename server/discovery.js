import { createPool, withTransaction } from "./db.js";
import { HttpClientError, httpRequest } from "./google_providers.js";

export const LIVE_LISTING_SOURCE = "simplify";
const BOARDS = [
  ["New-Grad-Positions", "new-grad", "New Grad"],
  ["Summer2027-Internships", "intern", "Intern"],
];
const SOFTWARE_CATEGORIES = new Set(["Software", "Software Engineering"]);

function compareStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertHttpUrl(value) {
  if (typeof value !== "string") {
    throw new Error("Invalid URL.");
  }
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Invalid HTTP URL.");
  }
}

export function rankListings(listings, preferences = {}) {
  const careerLevel = preferences.careerLevel || "";
  const location = (preferences.location || "").trim().toLowerCase();
  const workArrangement = preferences.workArrangement || "";
  const preferenceCount = [careerLevel, location, workArrangement].filter(
    Boolean
  ).length;

  const ranked = listings.map((job) => {
    const level = Boolean(careerLevel && job.type === careerLevel);
    const place = Boolean(
      location && String(job.location || "").toLowerCase().includes(location)
    );
    const arrangement = Boolean(
      workArrangement && job.workArrangement === workArrangement
    );
    const matches = Number(level) + Number(place) + Number(arrangement);

    let match;
    if (!preferenceCount) {
      match = null;
    } else if (!matches) {
      match = "none";
    } else if (matches === preferenceCount) {
      match = "perfect";
    } else if (matches === preferenceCount - 1) {
      match = "great";
    } else {
      match = "good";
    }

    const weight = 4 * Number(level) + 2 * Number(place) + Number(arrangement);
    return {
      key: [-matches, -weight, job.company, job.role, job.id],
      job: { ...job, preferenceMatch: match },
    };
  });

  ranked.sort((a, b) => {
    if (a.key[0] !== b.key[0]) return a.key[0] - b.key[0];
    if (a.key[1] !== b.key[1]) return a.key[1] - b.key[1];
    return (
      compareStr(a.key[2], b.key[2]) ||
      compareStr(a.key[3], b.key[3]) ||
      compareStr(a.key[4], b.key[4])
    );
  });

  return ranked.map((entry) => entry.job);
}

export function normalizeBoard(jobs, boardId, careerLevel) {
  if (!Array.isArray(jobs)) {
    throw new Error("The job board did not return a listings array.");
  }
  const listings = new Map();
  for (const job of jobs) {
    if (!job || typeof job !== "object" || Array.isArray(job)) {
      throw new Error("The job board returned an invalid listing.");
    }
    if (job.active !== true || job.is_visible !== true) {
      continue;
    }
    if (!SOFTWARE_CATEGORIES.has(job.category)) {
      continue;
    }

    let jobId;
    let company;
    let title;
    let location;
    let url;
    try {
      if (job.id === undefined || job.id === null) {
        throw new Error("Missing id");
      }
      jobId = `simplify:${boardId}:${job.id}`;
      company = job.company_name.trim();
      title = job.title.trim();
      const locations = job.locations;
      if (!Array.isArray(locations)) {
        throw new Error("Expected an array of locations.");
      }
      location = locations.join(" · ") || "Unspecified";
      url = job.url;
      assertHttpUrl(url);
    } catch {
      throw new Error("The board returned an invalid software listing.");
    }

    const label = `${location} ${title}`.toLowerCase();
    let arrangement;
    if (/\bhybrid\b/.test(label)) {
      arrangement = "Hybrid";
    } else if (/\bremote\b/.test(label)) {
      arrangement = "Remote";
    } else if (/\b(?:on[- ]?site|in[- ]person)\b/.test(label)) {
      arrangement = "In person";
    } else {
      arrangement = "Unspecified";
    }

    listings.set(jobId, {
      id: jobId,
      company,
      role: title,
      type: careerLevel,
      location,
      workArrangement: arrangement,
      applyUrl: url,
    });
  }
  return [...listings.values()];
}

export async function replaceListings(db, source, listings) {
  await db.query("SELECT pg_advisory_xact_lock(409002, hashtext(\$1))", [source]);
  await db.query("UPDATE listings SET active = false WHERE source = \$1", [
    source,
  ]);
  if (listings.length === 0) return;

  const ids = listings.map((job) => job.id);
  const details = listings.map((job) => JSON.stringify(job));
  await db.query(
    `INSERT INTO listings (id, source, details)
     SELECT id, $1, details::jsonb
     FROM UNNEST($2::text[], $3::text[]) AS t(id, details)
     ON CONFLICT (id) DO UPDATE SET details = EXCLUDED.details, active = true`,
    [source, ids, details]
  );
}

export async function fetchListings(fetchImpl = globalThis.fetch) {
  const listings = [];
  for (const [repo, boardId, careerLevel] of BOARDS) {
    const url = `https://raw.githubusercontent.com/SimplifyJobs/${repo}/dev/.github/scripts/listings.json`;
    const res = await httpRequest(fetchImpl, url, {
      method: "GET",
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      throw new HttpClientError(res.status, `Failed to fetch ${repo} (${res.status})`);
    }
    listings.push(...normalizeBoard(await res.json(), boardId, careerLevel));
  }
  return listings;
}

export async function refreshListings(
  settings,
  { force = false, fetchImpl = globalThis.fetch } = {}
) {
  const pool = createPool(settings);
  try {
    return await withTransaction(pool, async (db) => {
      const { rows: lockRows } = await db.query(
        "SELECT pg_try_advisory_xact_lock(409002, hashtext(\$1)) AS acquired",
        [LIVE_LISTING_SOURCE]
      );
      if (!lockRows[0].acquired) {
        return null;
      }

      if (!force) {
        const { rows: freshRows } = await db.query(
          `SELECT 1 FROM listing_refreshes
           WHERE source = $1 AND refreshed_at > now() - interval '24 hours'`,
          [LIVE_LISTING_SOURCE]
        );
        if (freshRows.length > 0) {
          return null;
        }
      }

      const listings = await fetchListings(fetchImpl);
      await replaceListings(db, LIVE_LISTING_SOURCE, listings);
      await db.query(
        `INSERT INTO listing_refreshes (source, refreshed_at)
         VALUES ($1, clock_timestamp())
         ON CONFLICT (source) DO UPDATE SET refreshed_at = EXCLUDED.refreshed_at`,
        [LIVE_LISTING_SOURCE]
      );
      return listings.length;
    });
  } finally {
    await pool.end();
  }
}