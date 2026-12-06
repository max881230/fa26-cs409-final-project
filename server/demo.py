from psycopg.types.json import Jsonb

from .discovery import replace_listings
from .email_updates import record_suggestion
from .models import RecordSuggestion
from .workspace import track_listing


PROFILE = {
    "name": "UIUC CS undergraduate",
    "preferences": {"careerLevel": "New Grad", "location": "San Francisco", "workArrangement": "Hybrid"},
}

DEMO_ROLES = [
    ("asana", "Asana", "Software Engineer, New Grad", "New Grad", "San Francisco, CA", "Hybrid", "https://asana.com/jobs"),
    ("figma", "Figma", "Software Engineer, New Grad", "New Grad", "San Francisco, CA", "Hybrid", "https://www.figma.com/careers/"),
    ("notion", "Notion", "Frontend Engineer, New Grad", "New Grad", "San Francisco, CA", "Hybrid", "https://www.notion.com/careers"),
    ("stripe", "Stripe", "Software Engineer, New Grad", "New Grad", "New York, NY", "Hybrid", "https://stripe.com/jobs"),
    ("linear", "Linear", "Product Engineer, New Grad", "New Grad", "United States", "Remote", "https://linear.app/careers"),
    ("google", "Google", "Software Engineer, Early Career", "New Grad", "Mountain View, CA", "Hybrid", "https://www.google.com/about/careers/applications/"),
    ("microsoft", "Microsoft", "Software Engineer, University Graduate", "New Grad", "Redmond, WA", "Hybrid", "https://careers.microsoft.com/"),
    ("nvidia", "NVIDIA", "Systems Software Engineer, New Grad", "New Grad", "Santa Clara, CA", "In person", "https://www.nvidia.com/en-us/about-nvidia/careers/"),
    ("meta", "Meta", "Software Engineer, University Grad", "New Grad", "Menlo Park, CA", "In person", "https://www.metacareers.com/"),
    ("datadog", "Datadog", "Backend Engineer Intern", "Intern", "New York, NY", "In person", "https://careers.datadoghq.com/"),
    ("canva", "Canva", "Frontend Engineer Intern", "Intern", "San Francisco, CA", "Hybrid", "https://www.lifeatcanva.com/"),
    ("github", "GitHub", "Software Engineer Intern", "Intern", "United States", "Remote", "https://www.github.careers/"),
    ("cloudflare", "Cloudflare", "Software Engineer, Developer Platform", "Experienced", "Austin, TX", "Hybrid", "https://www.cloudflare.com/careers/"),
    ("dropbox", "Dropbox", "Backend Software Engineer", "Experienced", "United States", "Remote", "https://jobs.dropbox.com/"),
]


def load_demo_listings(db):
    listings = [
        {"id": f"demo:{key}", "company": company, "role": role, "type": level,
         "location": location, "workArrangement": arrangement, "applyUrl": url}
        for key, company, role, level, location, arrangement, url in DEMO_ROLES
    ]
    replace_listings(db, "demo", listings)


def chicago_time(date_time):
    return {"startsAt": f"{date_time}:00-06:00", "timeZone": "America/Chicago"}


def reset_demo_workspace(db, user):
    account_id = user["id"]
    db.execute("DELETE FROM email_updates WHERE account_id = %s", (account_id,))
    db.execute("DELETE FROM skips WHERE account_id = %s", (account_id,))
    db.execute("DELETE FROM applications WHERE account_id = %s", (account_id,))
    db.execute(
        "UPDATE accounts SET preferences = %s WHERE id = %s",
        (Jsonb(PROFILE["preferences"]), account_id),
    )
    seed_demo_workspace(db, user)


def seed_demo_workspace(db, user):
    if not db.execute("SELECT 1 FROM listings WHERE source = 'demo' LIMIT 1").fetchone():
        load_demo_listings(db)
    for key, stage in [("figma", "Applied"), ("notion", "Interviewing"), ("stripe", "Applied"), ("linear", "Saved")]:
        track_listing(db, user, f"demo:{key}", "Saved" if stage == "Saved" else "Applied")
        db.execute(
            "UPDATE applications SET stage = %s WHERE account_id = %s AND id = %s",
            (stage, user["id"], f"demo:{key}"),
        )
    db.execute(
        "UPDATE applications SET notes = %s WHERE account_id = %s AND id = 'demo:figma'",
        ("Review my UIUC CS portfolio and prepare questions about the new-grad program.", user["id"]),
    )
    for event_id, app_id, kind, title, when in [
        ("notion-screen", "notion", "Interview", "Recruiter screen", chicago_time("2026-11-11T10:00")),
        ("stripe-oa", "stripe", "Deadline", "OA due", chicago_time("2026-11-18T18:00")),
        ("linear-deadline", "linear", "Deadline", "Application due", {"date": "2026-11-25"}),
    ]:
        details = {"id": event_id, "title": title, "kind": kind, "when": when, "url": None}
        db.execute(
            "INSERT INTO events (account_id, id, app_id, details) VALUES (%s, %s, %s, %s)",
            (user["id"], event_id, f"demo:{app_id}", Jsonb(details)),
        )

    for key, day, title, excerpt, stage, event in [
        ("figma", 17, "Technical interview invitation",
         "Join our technical interview on November 19 at 2:00 PM Central Time.",
         "Interviewing",
         {"action": "create", "replacesEventId": None, "title": "Technical interview", "kind": "Interview",
          "when": chicago_time("2026-11-19T14:00"), "url": "https://example.com/demo/figma-interview"}),
        ("notion", 16, "Final interview invitation",
         "We would like to invite you to a final interview. Scheduling details will follow.",
         "Interviewing",
         {"action": "create", "replacesEventId": None, "title": "Final interview", "kind": "Interview",
          "when": None, "url": None}),
        ("stripe", 15, "Assessment deadline extended",
         "Your coding assessment is now due November 21 at 6:00 PM Central Time.",
         "Applied",
         {"action": "replace", "replacesEventId": "stripe-oa", "title": "OA due", "kind": "Deadline",
          "when": chicago_time("2026-11-21T18:00"), "url": "https://example.com/demo/stripe-assessment"}),
        ("linear", 14, "Application received",
         "We received your Product Engineer, New Grad application. No action is needed.",
         "Applied", None),
    ]:
        record_suggestion(db, user["id"], RecordSuggestion.model_validate({
            "source": {"mailboxId": "demo-mailbox", "messageId": f"{key}-message"},
            "appId": f"demo:{key}", "title": title, "from": f"{key}-recruiting@example.com",
            "receivedAt": f"2026-11-{day}T15:00:00Z", "excerpt": excerpt,
            "suggestedStage": stage, "event": event,
        }))
