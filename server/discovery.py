import re

import httpx
from psycopg.types.json import Jsonb

from .db import connect
from .models import http_url


LIVE_LISTING_SOURCE = "simplify"
BOARDS = (
    ("New-Grad-Positions", "new-grad", "New Grad"),
    ("Summer2027-Internships", "intern", "Intern"),
)
SOFTWARE_CATEGORIES = ("Software", "Software Engineering")


def rank_listings(listings, preferences):
    career_level = preferences.get("careerLevel")
    location = preferences.get("location", "").strip().casefold()
    work_arrangement = preferences.get("workArrangement")
    preference_count = sum(map(bool, (career_level, location, work_arrangement)))

    def rank(job):
        level = bool(career_level and job["type"] == career_level)
        place = bool(location and location in job["location"].casefold())
        arrangement = bool(work_arrangement and job["workArrangement"] == work_arrangement)
        matches = level + place + arrangement
        if not preference_count:
            match = None
        elif not matches:
            match = "none"
        elif matches == preference_count:
            match = "perfect"
        elif matches == preference_count - 1:
            match = "great"
        else:
            match = "good"
        weight = 4 * level + 2 * place + arrangement
        key = (-matches, -weight, job["company"], job["role"], job["id"])
        return key, {**job, "preferenceMatch": match}

    return [job for _, job in sorted(map(rank, listings), key=lambda entry: entry[0])]


def normalize_board(jobs, board_id, career_level):
    if not isinstance(jobs, list):
        raise ValueError("The job board did not return a listings array.")
    listings = {}
    for job in jobs:
        if not isinstance(job, dict):
            raise ValueError("The job board returned an invalid listing.")
        if job.get("active") is not True or job.get("is_visible") is not True:
            continue
        if job.get("category") not in SOFTWARE_CATEGORIES:
            continue
        try:
            job_id = f"simplify:{board_id}:{job['id']}"
            company = job["company_name"].strip()
            title = job["title"].strip()
            locations = job["locations"]
            if not isinstance(locations, list):
                raise ValueError("Expected an array of locations.")
            location = " · ".join(locations) or "Unspecified"
            url = job["url"]
            http_url.validate_python(url)
        except (KeyError, TypeError, AttributeError, ValueError) as error:
            raise ValueError("The board returned an invalid software listing.") from error

        label = f"{location} {title}".casefold()
        if re.search(r"\bhybrid\b", label):
            arrangement = "Hybrid"
        elif re.search(r"\bremote\b", label):
            arrangement = "Remote"
        elif re.search(r"\b(?:on[- ]?site|in[- ]person)\b", label):
            arrangement = "In person"
        else:
            arrangement = "Unspecified"

        listings[job_id] = {
            "id": job_id, "company": company, "role": title, "type": career_level,
            "location": location, "workArrangement": arrangement, "applyUrl": url,
        }
    return list(listings.values())


def replace_listings(db, source, listings):
    db.execute("SELECT pg_advisory_xact_lock(409002, hashtext(%s))", (source,))
    db.execute("UPDATE listings SET active = false WHERE source = %s", (source,))
    with db.cursor() as cursor:
        cursor.executemany(
            """INSERT INTO listings (id, source, details) VALUES (%s, %s, %s)
               ON CONFLICT (id) DO UPDATE SET details = EXCLUDED.details, active = true""",
            [(job["id"], source, Jsonb(job)) for job in listings],
        )


def fetch_listings():
    listings = []
    for repo, board_id, career_level in BOARDS:
        url = f"https://raw.githubusercontent.com/SimplifyJobs/{repo}/dev/.github/scripts/listings.json"
        response = httpx.get(url, timeout=20)
        response.raise_for_status()
        listings.extend(normalize_board(response.json(), board_id, career_level))
    return listings


def refresh_listings(settings, *, force=False):
    with connect(settings) as db:
        acquired = db.execute(
            "SELECT pg_try_advisory_xact_lock(409002, hashtext(%s)) AS acquired", (LIVE_LISTING_SOURCE,),
        ).fetchone()["acquired"]
        if not acquired:
            return None
        if not force and db.execute(
            "SELECT 1 FROM listing_refreshes WHERE source = %s AND refreshed_at > now() - interval '24 hours'",
            (LIVE_LISTING_SOURCE,),
        ).fetchone():
            return None

        listings = fetch_listings()
        replace_listings(db, LIVE_LISTING_SOURCE, listings)
        db.execute(
            """INSERT INTO listing_refreshes (source, refreshed_at) VALUES (%s, clock_timestamp())
               ON CONFLICT (source) DO UPDATE SET refreshed_at = EXCLUDED.refreshed_at""",
            (LIVE_LISTING_SOURCE,),
        )
        return len(listings)
