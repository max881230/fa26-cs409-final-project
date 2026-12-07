import json
import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from threading import Event
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import psycopg
from fastapi.testclient import TestClient
from psycopg import sql
from psycopg.conninfo import make_conninfo

from server.auth import SESSION
from server.db import Settings, connect, migrate
from server.discovery import LIVE_LISTING_SOURCE, normalize_board, refresh_listings, replace_listings
from server.main import create_app
from server.workspace import add_application


TEST_DATABASE = os.getenv("TEST_DATABASE_URL")
FIXTURES = Path(__file__).with_name("fixtures") / "email-update-cases.json"
SCHEDULE = {"startsAt": "2026-11-20T15:30:00-05:00", "timeZone": "America/New_York"}


@unittest.skipUnless(TEST_DATABASE, "Set TEST_DATABASE_URL to run the Postgres API tests.")
class DatabaseAPITest(unittest.TestCase):
    def setUp(self):
        self.background_listing_refresh = self.enterContext(patch("server.main.refresh_listings"))
        schema = "test_" + uuid4().hex
        with psycopg.connect(TEST_DATABASE, autocommit=True) as db:
            db.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        self.addCleanup(self.drop_schema, schema)
        self.settings = Settings(make_conninfo(TEST_DATABASE, options=f"-c search_path={schema}"))
        migrate(self.settings)
        self.app = create_app(self.settings)
        self.client = self.enterContext(TestClient(self.app, base_url=self.settings.origin))

    def drop_schema(self, schema):
        with psycopg.connect(TEST_DATABASE, autocommit=True) as db:
            db.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))

    def workspace(self, client=None):
        response = (client or self.client).get("/api/workspace")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def decision(self, suggestion, client=None, **fields):
        return (client or self.client).post(
            f"/api/email-updates/{suggestion}/decision", json=fields,
        )

class WorkspaceAPITests(DatabaseAPITest):
    def open_demo(self, client=None):
        client = client or self.client
        response = client.post("/api/auth/demo")
        self.assertEqual(response.status_code, 200, response.text)
        user = response.json()["user"]
        self.assertTrue(user["demo"])
        return user["id"]

    def record(self, message_id, app_id, **fields):
        response = self.client.post("/api/email-updates", json={
            "source": {"mailboxId": "test", "messageId": message_id},
            "appId": app_id, "title": "Recruiting update", "from": "recruiting@example.com",
            "excerpt": "Synthetic test message", "receivedAt": "2026-11-17T15:00:00Z",
            "suggestedStage": "Interviewing", "event": None, **fields,
        })
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["id"]

    def test_shared_cases_through_the_api(self):
        account = self.open_demo()
        fixtures = json.loads(FIXTURES.read_text())
        with connect(self.settings) as db:
            for app in fixtures["applications"]:
                add_application(db, account, app["id"], app["company"], app["role"], app["stage"])
        lookup = self.client.get("/api/applications").json()["applications"]
        self.assertCountEqual([app for app in lookup if app["id"].startswith("app-")], fixtures["applications"])
        records = {}
        for case in fixtures["cases"]:
            with self.subTest(case=case["name"]):
                if "replayOf" in case:
                    payload = records[case["replayOf"]]
                else:
                    message = case["message"]
                    payload = {
                        "source": {"mailboxId": fixtures["mailboxId"], "messageId": message["id"]},
                        "from": message["from"], "receivedAt": message["receivedAt"], **case["record"],
                    }
                records[case["name"]] = payload
                before = self.workspace()
                response = self.client.post("/api/email-updates", json=payload)
                self.assertEqual(response.json(), case["recorded"])
                after = self.workspace()
                self.assertEqual((after["apps"], after["events"]), (before["apps"], before["events"]))
                response = self.decision(case["recorded"]["id"], **case["decision"])
                self.assertEqual(response.json(), case["decided"])
                after = self.workspace()
                if "replayOf" in case:
                    self.assertEqual(after, before)
                else:
                    app = next(app for app in after["apps"] if app["id"] == case["decided"]["appId"])
                    self.assertEqual(app["stage"], case["decided"]["confirmedStage"])
                    if event := case["decided"]["event"]:
                        saved = [saved for saved in after["events"] if saved["id"] == event["id"]]
                        self.assertEqual(saved, [{"app": app["id"], **event}])

    def test_reviewer_supplies_schedule_and_corrects_the_match(self):
        self.open_demo()
        update = self.record("unscheduled", "demo:figma", event={
            "title": "Technical interview", "kind": "Interview", "action": "create",
            "replacesEventId": None, "when": None, "url": "https://example.com/interview",
        })
        before = self.workspace()
        self.assertEqual(self.decision(update, status="accepted", stage="Interviewing").status_code, 422)
        wrong_offset = {**SCHEDULE, "startsAt": "2026-11-20T15:30:00-06:00"}
        self.assertEqual(self.decision(update, status="accepted", stage="Interviewing", when=wrong_offset).status_code, 422)
        self.assertEqual(self.workspace(), before)

        request = {"status": "accepted", "stage": "Interviewing", "appId": "demo:notion", "when": SCHEDULE}
        result = self.decision(update, **request).json()
        event = result["event"]
        self.assertEqual(result["appId"], "demo:notion")
        self.assertEqual(event["when"], SCHEDULE)
        self.assertEqual(self.decision(update, status="ignored").json(), result)
        self.assertEqual(self.client.get("/api/applications/demo:figma").json()["stage"], "Applied")

        move = self.record("reschedule", "demo:notion", event={
            "title": event["title"], "kind": event["kind"], "action": "replace",
            "replacesEventId": event["id"], "when": SCHEDULE, "url": None,
        })
        self.assertEqual(self.decision(move, status="accepted", stage="Interviewing", appId="demo:figma").status_code, 404)
        figma = self.decision("gmail:demo-mailbox:figma-message", status="accepted", stage="Interviewing").json()["event"]
        corrected = self.decision(
            move, status="accepted", stage="Interviewing", appId="demo:figma", replacesEventId=figma["id"],
        ).json()
        self.assertEqual(corrected["event"], {**figma, "when": SCHEDULE})
        self.assertIn({"app": "demo:notion", **event}, self.workspace()["events"])

    def test_unmatched_interview_can_create_an_application_on_confirmation(self):
        self.open_demo()
        update = self.record("external-interview", None, event={
            "title": "Technical interview", "kind": "Interview", "action": "create",
            "replacesEventId": None, "when": None, "url": "https://example.com/interview",
        })
        application = {"company": "Quarry Systems", "role": "Backend Engineer"}
        request = {"status": "accepted", "stage": "Interviewing", "manualApplication": application}
        before = self.workspace()
        self.assertEqual(self.decision(update, **request, appId="demo:figma").status_code, 422)
        self.assertEqual(self.decision(update, **request).status_code, 422)
        self.assertEqual(self.workspace(), before)

        response = self.decision(update, **request, when=SCHEDULE)
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()
        app_id = result["appId"]
        self.assertEqual(app_id, f"app:{update}")
        self.assertEqual(result["event"]["when"], SCHEDULE)
        self.assertEqual(result["event"]["url"], "https://example.com/interview")
        after = self.workspace()
        created = next(app for app in after["apps"] if app["id"] == app_id)
        self.assertEqual({key: created[key] for key in application}, application)
        self.assertEqual(created["stage"], "Interviewing")
        self.assertEqual(len(created["history"]), 1)
        self.assertIn({"app": app_id, **result["event"]}, after["events"])
        self.assertEqual(self.decision(update, **request, when=SCHEDULE).json(), result)
        self.assertEqual(self.workspace(), after)

    def test_manual_application_conflict_can_be_resolved_with_existing_application(self):
        self.open_demo()
        update = self.record("another-figma-update", None)
        before = self.workspace()
        response = self.decision(
            update, status="accepted", stage="Interviewing",
            manualApplication={"company": " figma ", "role": "Software Engineer, New Grad"},
        )
        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["detail"]["applicationIds"], ["demo:figma"])
        self.assertEqual(self.workspace(), before)
        response = self.decision(update, status="accepted", stage="Interviewing", appId="demo:figma")
        self.assertEqual(response.json()["appId"], "demo:figma")
        self.assertEqual(len(self.workspace()["apps"]), len(before["apps"]))

    def test_concurrent_receipts_create_one_application(self):
        self.open_demo()
        proposal = {"company": "Quarry Systems", "role": "Backend Engineer, New Grad"}
        suggestions = [self.record(key, None, newApplication=proposal, suggestedStage="Applied") for key in ("a", "b")]
        cookie = self.client.cookies.get(SESSION)

        def confirm(suggestion):
            with TestClient(self.app, base_url=self.settings.origin, cookies={SESSION: cookie}) as client:
                return self.decision(suggestion, client, status="accepted", stage="Applied", createApplication=True)

        with ThreadPoolExecutor(max_workers=2) as executor:
            first, second = sorted(zip(executor.map(confirm, suggestions), suggestions), key=lambda pair: pair[0].status_code)
        self.assertEqual((first[0].status_code, second[0].status_code), (200, 409))
        app_id = first[0].json()["appId"]
        self.assertEqual(second[0].json()["detail"]["applicationIds"], [app_id])
        workspace = self.workspace()
        self.assertEqual([app["id"] for app in workspace["apps"] if app["company"] == proposal["company"]], [app_id])
        self.assertEqual(next(item["status"] for item in workspace["updates"] if item["id"] == second[1]), "pending")
        self.assertEqual(self.decision(second[1], status="accepted", stage="Applied", appId=app_id).json()["appId"], app_id)
        self.assertEqual(confirm(first[1]).json(), first[0].json())

    def test_ranking_refresh_and_isolation_with_google_sessions_and_demo(self):
        google_app = create_app(replace(self.settings, google_client_id="client", google_client_secret="secret", oauth_session_secret="session"))
        alice = self.enterContext(TestClient(google_app, base_url=self.settings.origin, follow_redirects=False))
        bob = self.enterContext(TestClient(google_app, base_url=self.settings.origin, follow_redirects=False))
        google = google_app.state.google
        google.server_metadata.update(authorization_endpoint="https://accounts.google.com/o/oauth2/v2/auth", _loaded_at=True)
        start = alice.get("/api/auth/google")
        parameters = parse_qs(urlsplit(start.headers["location"]).query)
        self.assertEqual(set(parameters["scope"][0].split()), {"openid", "email", "profile"})
        self.assertEqual(parameters["code_challenge_method"], ["S256"])
        self.assertIn("state", parameters)
        self.assertIn("nonce", parameters)
        self.assertTrue(alice.get("/api/auth/google/callback?code=code&state=wrong").headers["location"].endswith("?signIn=failed"))

        def sign_in(client, subject):
            with patch.object(google, "authorize_access_token", return_value={"userinfo": {"sub": subject, "name": "Same display name"}}):
                response = client.get("/api/auth/google/callback")
            self.assertEqual(response.status_code, 303)
            return client.get("/api/session").json()["user"]["id"]

        alice_id = sign_in(alice, "account-a")
        self.assertNotEqual(sign_in(bob, "account-b"), alice_id)
        initial = [
            {"id": "simplify:new-grad:101", "company": "Example", "role": "Software Engineer", "location": "Chicago",
             "workArrangement": "Hybrid", "type": "New Grad", "applyUrl": "https://example.org/101"},
            {"id": "simplify:intern:102", "company": "Example", "role": "Backend Engineer Intern", "location": "Remote (US)",
             "workArrangement": "Remote", "type": "Intern", "applyUrl": "https://example.org/102"},
        ]
        self.assertIsNone(self.workspace(alice)["listingsRefreshedAt"])
        with patch("server.discovery.fetch_listings", return_value=initial):
            self.assertEqual(refresh_listings(self.settings), 2)
        saved_id, intern_id = (job["id"] for job in initial)
        self.assertEqual(alice.put("/api/preferences", json={"careerLevel": "New Grad", "location": "Chicago", "workArrangement": "Hybrid"}).status_code, 200)
        self.assertEqual(bob.put("/api/preferences", json={"careerLevel": "Intern", "location": "Remote", "workArrangement": "Remote"}).status_code, 200)
        self.assertEqual([job["id"] for job in self.workspace(alice)["jobs"]], [saved_id, intern_id])
        self.assertEqual([job["id"] for job in self.workspace(bob)["jobs"]], [intern_id, saved_id])
        self.assertIsNotNone(self.workspace(alice)["listingsRefreshedAt"])
        self.assertEqual(self.workspace(alice)["listingsRefreshedAt"], self.workspace(bob)["listingsRefreshedAt"])

        self.assertEqual(alice.put(f"/api/tracker/listings/{saved_id}", json={"stage": "Saved"}).status_code, 204)
        self.assertEqual(alice.patch(f"/api/applications/{saved_id}", json={"notes": "Alice's notes"}).status_code, 204)
        self.assertEqual(alice.put(f"/api/skips/{saved_id}", json={"skipped": True}).status_code, 204)
        self.assertEqual(alice.post("/api/demo/reset").status_code, 403)
        self.assertEqual(bob.get(f"/api/applications/{saved_id}").status_code, 404)
        self.assertEqual(bob.patch(f"/api/applications/{saved_id}", json={"notes": "Bob's notes"}).status_code, 404)
        self.assertEqual(self.workspace(bob)["skippedJobIds"], [])
        self.open_demo()
        self.assertIsNone(self.workspace()["listingsRefreshedAt"])
        suggestion = self.record("demo-only", None)
        self.assertEqual(self.decision(suggestion, bob, status="ignored").status_code, 404)
        self.assertEqual(self.client.get("/api/workspace").status_code, 200)
        self.assertEqual(alice.get("/api/applications/demo:figma").status_code, 404)
        self.assertEqual(self.client.put(f"/api/tracker/listings/{saved_id}", json={"stage": "Saved"}).status_code, 404)

        with connect(self.settings) as db:
            replace_listings(db, LIVE_LISTING_SOURCE, initial[1:])
        with connect(self.settings) as db:
            replace_listings(db, LIVE_LISTING_SOURCE, [{**initial[0], "location": "Chicago, IL (Hybrid)"}, initial[1]])
        self.assertEqual(alice.post("/api/auth/sign-out").status_code, 204)
        self.assertEqual(alice.get("/api/workspace").status_code, 401)
        self.assertEqual(sign_in(alice, "account-a"), alice_id)
        workspace = self.workspace(alice)
        self.assertEqual([job["id"] for job in workspace["jobs"] if job["id"] not in workspace["skippedJobIds"]], [intern_id])
        self.assertEqual(next(app["notes"] for app in workspace["apps"] if app["id"] == saved_id), "Alice's notes")
        self.assertEqual(workspace["preferences"]["careerLevel"], "New Grad")
        self.assertEqual(alice.put(f"/api/skips/{saved_id}", json={"skipped": False}).status_code, 204)
        self.assertEqual(self.workspace(alice)["skippedJobIds"], [])

    def test_demo_sessions_reopen_their_own_workspace(self):
        self.assertEqual(self.client.get("/api/session").json(), {"user": None, "googleEnabled": False})
        self.assertEqual(self.client.get("/api/auth/google").status_code, 503)
        first = self.open_demo()
        second = self.enterContext(TestClient(self.app, base_url=self.settings.origin))
        self.assertNotEqual(first, self.open_demo(second))
        self.assertEqual(self.client.patch("/api/applications/demo:figma", json={"notes": "Only first browser"}).status_code, 204)
        self.assertNotEqual(second.get("/api/applications/demo:figma").json()["notes"], "Only first browser")
        self.assertEqual(self.client.post("/api/auth/sign-out").status_code, 204)
        self.assertEqual(self.open_demo(), first)
        self.assertEqual(self.client.get("/api/applications/demo:figma").json()["notes"], "Only first browser")
        workspace = self.workspace()
        self.assertTrue(all(job["id"].startswith("demo:") for job in workspace["jobs"]))
        tracked_ids = {app["id"] for app in workspace["apps"]}
        first_untracked = next(job for job in workspace["jobs"] if job["id"] not in tracked_ids)
        self.assertEqual((first_untracked["id"], first_untracked["preferenceMatch"]), ("demo:asana", "perfect"))

    def test_remove_application_cascades_workspace_events_for_its_account(self):
        app_id = "demo:figma"
        path = f"/api/applications/{app_id}"
        self.assertEqual(self.client.delete(path).status_code, 401)
        account = self.open_demo()
        other = self.enterContext(TestClient(self.app, base_url=self.settings.origin))
        self.open_demo(other)
        other_workspace = self.workspace(other)
        update_id = "gmail:demo-mailbox:figma-message"
        decision = self.decision(update_id, status="accepted", stage="Interviewing").json()
        event_id = decision["event"]["id"]

        def is_queued():
            with connect(self.settings) as db:
                return db.execute(
                    "SELECT 1 FROM calendar_sync WHERE account_id = %s AND event_id = %s", (account, event_id),
                ).fetchone() is not None

        self.assertTrue(is_queued())
        before = self.workspace()
        self.assertEqual(self.client.delete(path).status_code, 204)
        self.assertEqual(self.client.delete(path).status_code, 204)
        self.assertEqual(self.client.get(path).status_code, 404)
        self.assertFalse(is_queued())

        after = self.workspace()
        self.assertEqual(after["apps"], [app for app in before["apps"] if app["id"] != app_id])
        self.assertEqual(after["events"], [event for event in before["events"] if event["app"] != app_id])
        self.assertEqual(after["updates"], before["updates"])
        self.assertEqual(after["jobs"], before["jobs"])
        self.assertEqual(self.workspace(other), other_workspace)

    def test_remove_application_unlinks_pending_email_matches(self):
        self.open_demo()
        app_id = "demo:stripe"
        replacement_id = "gmail:demo-mailbox:stripe-message"
        candidate_id = self.record("candidate", None, candidateAppIds=[app_id, "demo:linear"])
        self.assertEqual(self.client.delete(f"/api/applications/{app_id}").status_code, 204)
        self.assertEqual(self.client.put(f"/api/tracker/listings/{app_id}", json={"stage": "Saved"}).status_code, 204)

        updates = {update["id"]: update for update in self.workspace()["updates"]}
        replacement = updates[replacement_id]
        self.assertEqual(replacement["status"], "pending")
        self.assertIsNone(replacement["appId"])
        self.assertIsNone(replacement["event"]["replacesEventId"])
        self.assertEqual(updates[candidate_id]["candidateAppIds"], ["demo:linear"])
        self.assertEqual(self.decision(replacement_id, status="accepted", stage="Applied").status_code, 422)
        response = self.decision(replacement_id, status="accepted", stage="Applied", appId="demo:linear",
                                 replacesEventId="linear-deadline")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["event"]["id"], "linear-deadline")

    def test_demo_reset_reseeds_only_the_current_workspace(self):
        self.assertEqual(self.client.post("/api/demo/reset").status_code, 401)
        account = self.open_demo()
        seeded = self.workspace()
        other = self.enterContext(TestClient(self.app, base_url=self.settings.origin))
        self.open_demo(other)
        self.assertEqual(other.patch("/api/applications/demo:figma", json={"notes": "Other demo"}).status_code, 204)
        other_workspace = self.workspace(other)

        self.assertEqual(self.client.put("/api/tracker/listings/demo:google", json={"stage": "Saved"}).status_code, 204)
        self.assertEqual(self.client.patch("/api/applications/demo:figma", json={"notes": "Practice notes"}).status_code, 204)
        self.assertEqual(self.client.put("/api/skips/demo:meta", json={"skipped": True}).status_code, 204)
        self.assertEqual(self.client.put("/api/preferences", json={
            "careerLevel": "Intern", "location": "Chicago", "workArrangement": "Remote",
        }).status_code, 200)
        self.assertEqual(self.decision("gmail:demo-mailbox:figma-message", status="accepted", stage="Interviewing").status_code, 200)
        self.assertEqual(self.decision("gmail:demo-mailbox:linear-message", status="ignored").status_code, 200)

        self.assertEqual(self.client.post("/api/demo/reset").status_code, 204)
        restored = self.workspace()
        self.assertEqual(self.client.get("/api/session").json()["user"]["id"], account)
        self.assertEqual(self.workspace(other), other_workspace)
        for field in ("events", "jobs", "preferences", "skippedJobIds", "updates"):
            self.assertEqual(restored[field], seeded[field])
        for app in restored["apps"]:
            # The seed history date reflects when the demo was opened or reset.
            app["history"] = [entry["label"] for entry in app["history"]]
        for app in seeded["apps"]:
            app["history"] = [entry["label"] for entry in app["history"]]
        self.assertEqual(restored["apps"], seeded["apps"])
        self.assertEqual(self.client.post("/api/demo/reset").status_code, 204)
        self.assertEqual(self.workspace()["events"], seeded["events"])

    def test_daily_listing_refresh_preserves_snapshot_on_failure(self):
        sample = {
            "id": "101", "company_name": "Example", "title": "Software Engineer", "category": "Software",
            "active": True, "is_visible": True, "locations": ["Chicago, IL (Hybrid)", "Austin, TX"],
            "url": "https://example.org/101",
        }
        grad = normalize_board([
            sample, {**sample, "id": "closed", "active": False}, {**sample, "id": "hidden", "is_visible": False},
            {**sample, "id": "product", "category": "Product"},
        ], "new-grad", "New Grad")
        intern = normalize_board([{**sample, "locations": ["Remote (US)"], "category": "Software Engineering"}],
                                 "intern", "Intern")
        self.assertEqual([(job["id"], job["type"], job["workArrangement"]) for job in grad + intern], [
            ("simplify:new-grad:101", "New Grad", "Hybrid"), ("simplify:intern:101", "Intern", "Remote"),
        ])
        self.assertEqual(grad[0]["location"], "Chicago, IL (Hybrid) · Austin, TX")

        with patch("server.discovery.fetch_listings", return_value=grad + intern) as fetch:
            self.assertEqual(refresh_listings(self.settings), 2)
            self.assertIsNone(refresh_listings(self.settings))
            fetch.assert_called_once_with()
        with connect(self.settings) as db:
            db.execute("UPDATE listing_refreshes SET refreshed_at = now() - interval '25 hours'")
            before = db.execute("SELECT refreshed_at FROM listing_refreshes").fetchone()
        with patch("server.discovery.fetch_listings", side_effect=ValueError("Invalid snapshot")):
            with self.assertRaises(ValueError):
                refresh_listings(self.settings)
        with connect(self.settings) as db:
            self.assertEqual(db.execute("SELECT refreshed_at FROM listing_refreshes").fetchone(), before)
            self.assertEqual(db.execute("SELECT count(*) AS count FROM listings WHERE active").fetchone()["count"], 2)
        with patch("server.discovery.fetch_listings", return_value=intern):
            self.assertEqual(refresh_listings(self.settings), 1)
        with connect(self.settings) as db:
            after = db.execute("SELECT refreshed_at FROM listing_refreshes").fetchone()
            self.assertGreater(after["refreshed_at"], before["refreshed_at"])
            self.assertEqual(db.execute("SELECT id FROM listings WHERE active").fetchall(), [{"id": intern[0]["id"]}])

    def test_startup_schedules_listing_refresh_for_personal_accounts(self):
        started = Event()
        self.background_listing_refresh.side_effect = lambda settings: started.set()
        settings = replace(self.settings, google_client_id="client", google_client_secret="secret", oauth_session_secret="session")
        with TestClient(create_app(settings)):
            self.assertTrue(started.wait(5))
