import re

import httpx
from psycopg.types.json import Jsonb

from .models import http_url


BOARD_URL = "https://boards-api.greenhouse.io/v1/boards/cloudflare/jobs"
SWE_TITLE = re.compile(r"\b(?:software|backend|back[- ]end|frontend|front[- ]end|full[- ]stack|platform)\b.*\bengineer\b", re.I)


def rank_listings(listings, preferences):
    location = preferences.get("location", "").casefold()

    def score(job):
        level = job["type"] == preferences.get("careerLevel")
        place = bool(location and location in job["location"].casefold())
        arrangement = job["workArrangement"] == preferences.get("workArrangement")
        return 4 * level + 2 * place + arrangement

    return sorted(listings, key=lambda job: (-score(job), job["company"], job["role"], job["id"]))


def normalize_greenhouse(jobs):
    listings = []
    for job in jobs:
        title = job["title"].strip()
        if not SWE_TITLE.search(title):
            continue
        location = (job.get("location") or {}).get("name") or "Unspecified"
        label = location.casefold()
        if "hybrid" in label:
            arrangement = "Hybrid"
        elif "remote" in label:
            arrangement = "Remote"
        elif "on-site" in label or "onsite" in label or "in person" in label:
            arrangement = "In person"
        else:
            arrangement = "Unspecified"

        if re.search(r"\bintern(?:ship)?\b", title, re.I):
            level = "Intern"
        elif re.search(r"\b(?:new grad(?:uate)?|university grad(?:uate)?|early career)\b", title, re.I):
            level = "New Grad"
        else:
            level = "Experienced"
        http_url.validate_python(job["absolute_url"])
        listings.append({
            "id": f"greenhouse:cloudflare:{job['id']}",
            "company": "Cloudflare", "role": title, "type": level, "location": location,
            "workArrangement": arrangement, "applyUrl": job["absolute_url"],
        })
    return listings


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
    response = httpx.get(BOARD_URL, timeout=20)
    response.raise_for_status()
    jobs = response.json()["jobs"]
    if not isinstance(jobs, list):
        raise ValueError("Greenhouse did not return a jobs array.")
    return normalize_greenhouse(jobs)
