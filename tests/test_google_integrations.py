import base64
import json
import unittest
from dataclasses import replace
from datetime import datetime
from email.message import EmailMessage
from threading import Event
from urllib.parse import parse_qs, urlsplit
from unittest.mock import patch
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

from server.auth import SESSION, token_hash
from server.db import connect, migrate
from server.discovery import refresh_listings
from server.email_updates import decide_suggestion
from server.google_providers import CALENDAR, SCOPES, gmail_message, token_cipher
from server.google_sync import sync_account, sync_integrations
from server.main import create_app
from server.models import Decision
from server.recruiting_email_harness import INBOX, fixture_model
from server.workspace import add_application
from test_workspace_api import DatabaseAPITest


CASES = {case["name"]: case for case in INBOX["cases"]}


def raw_message(message):
    mime = EmailMessage()
    mime["From"] = message["from"]
    mime["Subject"] = message["subject"]
    mime.set_content(message["body"])
    return {
        "id": message["id"], "threadId": "recruiting-thread",
        "internalDate": str(int(datetime.fromisoformat(message["receivedAt"]).timestamp() * 1000)),
        "raw": base64.urlsafe_b64encode(mime.as_bytes()).decode().rstrip("="),
    }


class Providers:
    def __init__(self):
        self.messages = {case["message"]["id"]: case["message"] for case in CASES.values() if "message" in case}
        self.models = []
        self.cursors = []
        self.events = {}
        self.calendar_requests = []
        self.fail_after_insert = False
        self.fail_model_subject = None
        self.history_replay = True

    def __call__(self, request):
        path = request.url.path
        if request.url.host == "oauth2.googleapis.com":
            refresh = parse_qs(request.content.decode())["refresh_token"][0]
            return httpx.Response(200, json={"access_token": refresh + "-access"})
        if request.url.host == "gmail.googleapis.com":
            assert request.headers["authorization"] == "Bearer gmail-test-access"
            if path.endswith("/profile"):
                return httpx.Response(200, json={"historyId": "100"})
            if path.endswith("/history"):
                self.cursors.append(request.url.params["startHistoryId"])
                added = [{"message": {"id": key}} for key in self.messages] if self.history_replay else []
                return httpx.Response(200, json={"historyId": "105", "history": [{"messagesAdded": added}]})
            if path.endswith("/messages"):
                assert request.url.params["q"].startswith("newer_than:15d ")
                ids = sorted(self.messages, reverse=True)
                page = request.url.params.get("pageToken")
                return httpx.Response(200, json={
                    "messages": [{"id": key} for key in (ids[2:] if page else ids[:2])],
                    **({"nextPageToken": "next"} if not page and len(ids) > 2 else {}),
                })
            return httpx.Response(200, json=raw_message(self.messages[path.rsplit("/", 1)[-1]]))
        if request.url.host == "api.openai.com":
            data = json.loads(request.content)
            assert not data["store"] and data["text"]["format"]["strict"] and "untrusted" in data["instructions"]
            message = json.loads(data["input"])
            self.models.append(message["subject"])
            if message["subject"] == self.fail_model_subject:
                self.fail_model_subject = None
                return httpx.Response(503)
            return httpx.Response(200, json={"output": [{"content": [{
                "type": "output_text", "text": json.dumps({"proposal": fixture_model(message)}),
            }]}]})

        assert str(request.url).startswith(CALENDAR)
        assert request.headers["authorization"] == "Bearer calendar-test-access"
        payload = json.loads(request.content)
        event_id = payload.get("id") or path.rsplit("/", 1)[-1]
        self.calendar_requests.append((request.method, event_id))
        if request.method == "POST" and event_id in self.events:
            return httpx.Response(409)
        self.events[event_id] = payload
        if self.fail_after_insert and request.method == "POST":
            self.fail_after_insert = False
            raise httpx.ReadTimeout("fixture simulates a lost Calendar response", request=request)
        return httpx.Response(200, json={"id": event_id})


class GoogleIntegrationTests(DatabaseAPITest):
    def setUp(self):
        super().setUp()
        self.settings = replace(
            self.settings, google_client_id="client", google_client_secret="secret",
            oauth_session_secret="fixture-cookie-secret", openai_api_key="fixture-model-key",
        )
        self.app = create_app(self.settings)
        self.account, session = uuid4(), "fixture-google-session"
        self.client = TestClient(self.app, base_url=self.settings.origin, cookies={SESSION: session})
        self.addCleanup(self.client.close)
        cipher = token_cipher(self.settings)
        with connect(self.settings) as db:
            db.execute(
                "INSERT INTO accounts (id, provider, subject, name) VALUES (%s, 'google', %s, 'Fixture User')",
                (self.account, INBOX["mailboxId"]),
            )
            db.execute(
                "INSERT INTO sessions VALUES (%s, %s, now() + interval '1 day')", (token_hash(session), self.account),
            )
            db.execute(
                "INSERT INTO google_integrations (account_id, gmail_refresh, calendar_refresh) VALUES (%s, %s, %s)",
                (self.account, cipher.encrypt(b"gmail-test"), cipher.encrypt(b"calendar-test")),
            )
            for app in INBOX["applications"]:
                add_application(db, self.account, app["id"], app["company"], app["role"], app["stage"])
        self.providers = Providers()

    def sync(self):
        sync_integrations(self.settings, transport=httpx.MockTransport(self.providers))

    def approve(self, name, **edits):
        case = CASES[name]
        result = self.decision(case["recorded"]["id"], **(case["decision"] | edits))
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json(), case["decided"])

    def counts(self):
        with connect(self.settings) as db:
            return {
                table: db.execute(f"SELECT count(*) AS n FROM {table}").fetchone()["n"]
                for table in ("applications", "gmail_messages", "email_updates", "events", "calendar_sync")
            }

    def test_default_review_and_replaying_the_inbox(self):
        before = self.workspace()
        self.sync()
        self.assertEqual(self.client.get("/api/integrations").json()["autoConfirm"], False)
        imported = self.workspace()
        self.assertEqual(imported["apps"], before["apps"])
        self.assertEqual(imported["events"], [])
        self.assertEqual(len(imported["updates"]), 7)
        self.assertTrue(all(item["status"] == "pending" for item in imported["updates"]))
        self.assertEqual(self.providers.models, [case["message"]["subject"] for case in CASES.values() if "message" in case])
        for item in imported["updates"]:
            case = next(case for case in CASES.values() if case["recorded"]["id"] == item["id"])
            expected = case["record"].copy()
            if expected["event"] and expected["event"]["action"] == "replace":
                expected["event"] = {**expected["event"], "replacesEventId": None}
            if "candidateAppIds" in expected:
                self.assertCountEqual(item["candidateAppIds"], expected.pop("candidateAppIds"))
            self.assertEqual({key: item[key] for key in expected}, expected)
            source = self.client.get(f'/api/email-updates/{item["id"]}/source')
            self.assertEqual(source.status_code, 200)
            self.assertEqual(source.json()["body"].strip(), case["message"]["body"])

        for name in ("application-receipt", "interview-invitation", "online-assessment", "unmatched-application-receipt"):
            self.approve(name)
        self.sync()
        initial = dict(self.providers.events)
        self.assertEqual(len(initial), 2)
        interview_id, interview = next((key, item) for key, item in initial.items() if "interview" in item["summary"])
        assessment_id, assessment = next((key, item) for key, item in initial.items() if "OA due" in item["summary"])
        self.assertEqual(interview["location"], CASES["interview-invitation"]["decided"]["event"]["url"])
        self.assertEqual(interview["start"], {"dateTime": "2026-11-19T14:00:00-06:00", "timeZone": "America/Chicago"})
        self.assertEqual((assessment["start"], assessment["end"]), ({"date": "2026-11-25"}, {"date": "2026-11-26"}))
        self.assertEqual(assessment["location"], CASES["online-assessment"]["decided"]["event"]["url"])

        for name in ("interview-reschedule", "deadline-extension"):
            self.approve(name, replacesEventId=CASES[name]["record"]["event"]["replacesEventId"])
        self.sync()
        final = self.workspace()
        self.assertEqual({item["id"]: item["stage"] for item in final["apps"]}, {
            "app-granite-swe": "Interviewing", "app-granite-platform": "Applied",
            "app:gmail:demo-mailbox:msg-007": "Applied",
        })
        self.assertEqual([item["id"] for item in final["updates"] if item["status"] == "pending"],
                         [CASES["ambiguous-match"]["recorded"]["id"]])
        self.assertEqual(len(final["events"]), 2)
        self.assertEqual(set(self.providers.events), set(initial))
        moved = self.providers.events[interview_id]
        self.assertEqual(moved["location"], interview["location"])
        self.assertEqual(moved["start"], {"dateTime": "2026-11-20T15:30:00-06:00", "timeZone": "America/Chicago"})
        due = self.providers.events[assessment_id]
        self.assertEqual(due["location"], assessment["location"])
        self.assertEqual(due["start"], {"dateTime": "2026-11-27T18:00:00-06:00", "timeZone": "America/Chicago"})

        requests = self.providers.calendar_requests.copy()
        self.approve("already-processed-replay")
        self.sync()
        self.assertEqual(self.workspace(), final)
        self.assertEqual(self.providers.calendar_requests, requests)
        self.assertEqual(len(self.providers.models), 7)
        self.assertEqual(self.counts(), {
            "applications": 3, "gmail_messages": 7, "email_updates": 7, "events": 2, "calendar_sync": 2,
        })
        self.assertEqual(self.providers.cursors, ["100", "105", "105"])
        with connect(self.settings) as db:
            stored = {row["external_id"] for row in db.execute("SELECT external_id FROM calendar_sync")}
        self.assertEqual(stored, set(initial))

    def test_auto_confirm_and_calendar_retry_after_lost_response(self):
        keep = {"msg-002", "msg-006"}
        self.providers.messages = {key: value.copy() for key, value in self.providers.messages.items() if key in keep}
        self.providers.messages["msg-002"]["from"] = "Granite Labs Recruiting <recruiting@granite-labs.example>"
        self.providers.fail_after_insert = True
        self.assertEqual(self.client.put("/api/integrations/gmail", json={"autoConfirm": True}).status_code, 204)
        self.sync()
        first = self.workspace()
        self.assertEqual({item["id"]: item["status"] for item in first["updates"]}, {
            "gmail:demo-mailbox:msg-002": "accepted", "gmail:demo-mailbox:msg-006": "pending",
        })
        status = self.client.get("/api/integrations").json()
        self.assertEqual(status["calendarPending"], 1)
        self.assertIn("retry", status["calendarError"])
        self.assertEqual(len(self.providers.events), 1)

        self.assertEqual(self.client.post("/api/integrations/retry").status_code, 204)
        self.sync()
        status = self.client.get("/api/integrations").json()
        self.assertEqual(status["calendarPending"], 0)
        self.assertIsNone(status["calendarError"])
        self.assertEqual(self.workspace(), first)
        self.assertEqual(len(self.providers.events), 1)
        key = next(iter(self.providers.events))
        self.assertEqual(self.providers.calendar_requests, [("POST", key), ("POST", key), ("PUT", key)])

    def test_batch_restart_uses_saved_queue_after_model_failure(self):
        self.providers.history_replay = False
        self.providers.fail_model_subject = CASES["interview-invitation"]["message"]["subject"]
        self.sync()
        self.assertEqual(len(self.workspace()["updates"]), 1)
        self.assertEqual(self.counts()["gmail_messages"], 7)
        self.sync()
        self.assertEqual(self.providers.cursors, ["100"])
        self.assertEqual(len(self.workspace()["updates"]), 7)
        self.assertEqual(self.providers.models.count(CASES["application-receipt"]["message"]["subject"]), 1)

    def test_manual_inbox_sync_is_account_scoped_and_resumes_failed_batches(self):
        self.settings = replace(self.settings, sync_mode="manual")
        self.app.state.settings = self.settings
        other_account = uuid4()
        with connect(self.settings) as db:
            db.execute(
                "INSERT INTO accounts (id, provider, subject, name) VALUES (%s, 'google', 'other', 'Other Pilot')",
                (other_account,),
            )
            db.execute(
                "INSERT INTO google_integrations (account_id, gmail_refresh) VALUES (%s, %s)",
                (other_account, token_cipher(self.settings).encrypt(b"gmail-test")),
            )
        self.providers.history_replay = False
        self.providers.fail_model_subject = CASES["interview-invitation"]["message"]["subject"]
        sync_url = "/api/integrations/gmail/sync"
        transport = httpx.MockTransport(self.providers)
        with patch("server.main.sync_integrations") as scheduled, patch(
            "server.google_connections.sync_account", side_effect=lambda *args, **kwargs:
            sync_account(*args, **kwargs, transport=transport),
        ):
            with TestClient(self.app, base_url=self.settings.origin, cookies=self.client.cookies) as client:
                self.assertEqual(self.workspace(client)["syncMode"], "manual")
                self.assertEqual(self.workspace(client)["updates"], [])
                scheduled.assert_not_called()
                self.background_listing_refresh.assert_not_called()
                self.assertEqual(client.post(sync_url).status_code, 204)
                failed = client.get("/api/integrations").json()
                self.assertTrue(failed["gmailError"])
                self.assertIsNone(failed["gmailLastSyncedAt"])
                self.assertGreater(failed["gmailPending"], 0)
                self.assertEqual(client.post(sync_url).status_code, 204)
                completed = client.get("/api/integrations").json()
                self.assertIsNotNone(completed["gmailLastSyncedAt"])
                self.assertIsNone(completed["gmailError"])
                self.assertEqual(completed["gmailPending"], 0)
                imported = self.workspace(client)["updates"]
                self.assertEqual(len(imported), 7)
                self.assertEqual(client.post(sync_url).status_code, 204)
                self.assertEqual(self.workspace(client)["updates"], imported)
        with connect(self.settings) as db:
            other = db.execute(
                "SELECT gmail_cursor, gmail_last_synced_at FROM google_integrations WHERE account_id = %s",
                (other_account,),
            ).fetchone()
        self.assertEqual(other, {"gmail_cursor": None, "gmail_last_synced_at": None})

    def test_manual_calendar_export_attempts_after_confirm_and_retries_calendar_only(self):
        self.settings = replace(self.settings, sync_mode="manual")
        self.app.state.settings = self.settings
        self.sync()
        self.providers.fail_after_insert = True
        transport = httpx.MockTransport(self.providers)

        def with_provider_fixtures(*args, **kwargs):
            return sync_account(*args, **kwargs, transport=transport)

        with patch("server.main.sync_account", side_effect=with_provider_fixtures), patch(
            "server.google_connections.sync_account", side_effect=with_provider_fixtures,
        ):
            imported_cursors = self.providers.cursors.copy()
            self.approve("interview-invitation")
            status = self.client.get("/api/integrations").json()
            self.assertEqual(status["calendarPending"], 1)
            self.assertIn("Retry sync", status["calendarError"])
            self.assertEqual(len(self.workspace()["events"]), 1)
            self.assertEqual(self.client.post("/api/integrations/retry").status_code, 204)
            status = self.client.get("/api/integrations").json()
            self.assertEqual(status["calendarPending"], 0)
            self.assertIsNone(status["calendarError"])
            self.assertEqual(len(self.providers.events), 1)
            self.assertEqual(self.providers.cursors, imported_cursors)

    def test_manual_discover_refresh_obeys_the_cache_and_keeps_previous_listings_on_failure(self):
        self.app.state.settings = replace(self.settings, sync_mode="manual")
        self.enterContext(patch("server.main.refresh_listings", new=refresh_listings))
        refresh_url = "/api/listings/refresh"
        listing = {
            "id": "simplify:new-grad:1", "company": "Example", "role": "Software Engineer",
            "location": "Chicago", "workArrangement": "Hybrid", "type": "New Grad",
            "applyUrl": "https://example.org/jobs/1",
        }
        with patch("server.discovery.fetch_listings", return_value=[listing]) as fetch:
            self.assertEqual(self.client.post(refresh_url).status_code, 204)
            self.assertEqual(self.client.post(refresh_url).status_code, 204)
            fetch.assert_called_once_with()
        with connect(self.settings) as db:
            db.execute("UPDATE listing_refreshes SET refreshed_at = now() - interval '25 hours'")
        before = self.workspace()
        self.assertEqual([row["id"] for row in before["jobs"]], [listing["id"]])
        with patch("server.discovery.fetch_listings", side_effect=ValueError("Invalid snapshot")):
            self.assertEqual(self.client.post(refresh_url).status_code, 503)
        self.assertEqual(self.workspace(), before)

    def test_manual_sync_requires_a_signed_in_google_account_and_gmail_connection(self):
        self.app.state.settings = replace(self.settings, sync_mode="manual")
        sync_url = "/api/integrations/gmail/sync"
        with TestClient(self.app, base_url=self.settings.origin) as guest:
            for path in (sync_url, "/api/integrations/retry", "/api/listings/refresh"):
                self.assertEqual(guest.post(path).status_code, 401)
            self.assertEqual(guest.post("/api/auth/demo").status_code, 200)
            for path in (sync_url, "/api/integrations/retry", "/api/listings/refresh"):
                self.assertEqual(guest.post(path).status_code, 403)
        self.assertEqual(self.client.delete("/api/integrations/gmail").status_code, 204)
        self.assertEqual(self.client.post(sync_url).status_code, 409)

    def test_linkedin_job_alerts_are_skipped_without_discarding_direct_recruiting_mail(self):
        interview = CASES["interview-invitation"]["message"]
        alert_by_name = {
            "id": "alert-name", "from": "LinkedIn Job Alerts <jobs-noreply@linkedin.com>",
            "subject": "New software jobs near you", "body": "Apply to any of these job recommendations.",
            "receivedAt": "2026-11-17T13:00:00Z",
        }
        alert_by_subject = {
            **alert_by_name, "id": "alert-subject", "from": "LinkedIn <notifications@e.linkedin.com>",
            "subject": "Your job alert for Software Engineer",
        }
        self.providers.messages = {
            interview["id"]: {**interview, "from": "Recruiting Coordinator <recruiting@linkedin.com>"},
            alert_by_name["id"]: alert_by_name,
            alert_by_subject["id"]: alert_by_subject,
        }
        self.sync()
        self.sync()

        self.assertEqual(self.providers.models, [interview["subject"]])
        self.assertEqual([item["id"] for item in self.workspace()["updates"]],
                         [CASES["interview-invitation"]["recorded"]["id"]])
        with connect(self.settings) as db:
            skipped = db.execute(
                "SELECT id FROM gmail_messages WHERE processed AND payload IS NULL ORDER BY id",
            ).fetchall()
        self.assertEqual([row["id"] for row in skipped], [alert_by_name["id"], alert_by_subject["id"]])

    def test_long_sender_keeps_the_full_source_and_does_not_block_import(self):
        first = CASES["application-receipt"]["message"]
        sender = "Recruiting Coordinator " * 14 + "<recruiting@granite-labs.example>"
        message = {**first, "from": sender}
        self.providers.messages[first["id"]] = message
        full_sender = gmail_message(raw_message(message))["from"]
        self.assertGreater(len(full_sender), 300)

        self.sync()
        self.sync()

        updates = self.workspace()["updates"]
        self.assertEqual(len(updates), 7)
        update_id = CASES["application-receipt"]["recorded"]["id"]
        first_update = next(update for update in updates if update["id"] == update_id)
        self.assertEqual(first_update["title"], "Application received")
        self.assertEqual(first_update["from"], full_sender[:300].rstrip())
        self.assertEqual(self.client.get(f"/api/email-updates/{update_id}/source").json()["from"], full_sender)
        self.assertEqual(self.providers.models.count(first["subject"]), 1)
        self.assertIsNone(self.client.get("/api/integrations").json()["gmailError"])

    def test_lumen_only_configuration_imports_for_review(self):
        self.settings = replace(
            self.settings, recruiting_provider="lumen", openai_api_key="", lumen_api_key="fixture-lumen-key",
        )
        self.app.state.settings = self.settings
        self.providers.messages = {
            key: self.providers.messages[key] for key in ("msg-002", "msg-003")
        }
        attempts = []

        def respond(request):
            if request.url.host != "lumen.ncsa.illinois.edu":
                return self.providers(request)
            self.assertEqual(request.url.path, "/v1/chat/completions")
            self.assertEqual(request.headers["authorization"], "Bearer fixture-lumen-key")
            data = json.loads(request.content)
            self.assertEqual(data["model"], "qwen4-35b-a3b")
            system, user = data["messages"]
            self.assertEqual((system["role"], user["role"]), ("system", "user"))
            self.assertIn("untrusted", system["content"])
            message = json.loads(user["content"])
            self.assertEqual(set(message), {"from", "subject", "receivedAt", "body"})
            attempts.append(message["subject"])
            proposal = json.dumps({"proposal": fixture_model(message)})
            content = f"```json\n{proposal}\n```" if len(attempts) == 1 else "{"
            return httpx.Response(200, json={"choices": [{
                "finish_reason": "stop", "message": {"content": content},
            }]})

        status = self.client.get("/api/integrations").json()
        self.assertTrue(status["modelEnabled"])
        self.assertEqual(status["modelProvider"], "lumen")
        google = self.app.state.google_services["gmail"]
        google.server_metadata.update(authorization_endpoint="https://accounts.google.com/o/oauth2/v2/auth", _loaded_at=True)
        consent = self.client.get("/api/auth/google/connect/gmail", follow_redirects=False)
        self.assertEqual(consent.status_code, 302, consent.text)
        sync_integrations(self.settings, transport=httpx.MockTransport(respond))
        sync_integrations(self.settings, transport=httpx.MockTransport(respond))

        workspace = self.workspace()
        self.assertEqual(workspace["events"], [])
        self.assertEqual(len(attempts), 2)
        self.assertEqual(
            [(update["title"], update["status"]) for update in workspace["updates"]],
            [("Recruiting message needs review", "pending"), ("Technical interview invitation", "pending")],
        )

    def test_migration_backfills_legacy_events_without_resending_synced_events(self):
        self.sync()
        self.approve("online-assessment")
        self.sync()
        previously_exported = dict(self.providers.events)
        self.assertEqual(len(previously_exported), 1)

        with connect(self.settings) as db:
            # Recreate the state before the backfill, with decisions made before Calendar sync existed.
            db.execute("DELETE FROM schema_migrations WHERE version = '003_backfill_calendar_sync.sql'")
            for name in ("interview-invitation", "interview-reschedule"):
                case = CASES[name]
                decision = Decision(
                    **case["decision"], replacesEventId=case["record"]["event"]["replacesEventId"],
                )
                result = decide_suggestion(db, self.account, case["recorded"]["id"], decision)
                self.assertEqual(result, case["decided"])
        before = self.workspace()
        self.assertEqual(self.client.get("/api/integrations").json()["calendarPending"], 0)

        migrate(self.settings)
        migrate(self.settings)

        self.assertEqual(self.client.get("/api/integrations").json()["calendarPending"], 1)
        self.sync()
        self.assertEqual(self.client.get("/api/integrations").json()["calendarPending"], 0)
        self.assertEqual(self.workspace(), before)
        self.assertEqual(len(self.providers.events), 2)
        self.assertEqual([method for method, _ in self.providers.calendar_requests], ["POST", "POST"])
        for external_id, event in previously_exported.items():
            self.assertEqual(self.providers.events[external_id], event)
        interview = next(event for event in self.providers.events.values() if "interview" in event["summary"])
        self.assertEqual(interview["start"], {"dateTime": "2026-11-20T15:30:00-06:00", "timeZone": "America/Chicago"})
        self.assertEqual(interview["location"], CASES["interview-reschedule"]["decided"]["event"]["url"])

    def test_server_start_imports_without_a_workspace_request(self):
        finished = Event()

        def run(settings):
            sync_integrations(settings, transport=httpx.MockTransport(self.providers))
            finished.set()

        with patch("server.main.sync_integrations", side_effect=run):
            with TestClient(self.app, base_url=self.settings.origin):
                self.assertTrue(finished.wait(5), "Background import did not finish")
                self.assertEqual(self.counts()["email_updates"], 7)

    def test_separate_oauth_consent_is_bound_to_the_workspace_account(self):
        self.client.delete("/api/integrations/gmail")
        google = self.app.state.google_services["gmail"]
        google.server_metadata.update(authorization_endpoint="https://accounts.google.com/o/oauth2/v2/auth", _loaded_at=True)
        response = self.client.get("/api/auth/google/connect/gmail", follow_redirects=False)
        self.assertEqual(response.status_code, 302, response.text)
        parameters = parse_qs(urlsplit(response.headers["location"]).query)
        self.assertEqual(set(parameters["scope"][0].split()), {"openid", SCOPES["gmail"]})
        self.assertEqual(parameters["access_type"], ["offline"])
        self.assertIn("code_challenge", parameters)
        self.assertIn("nonce", parameters)
        callback = "/api/auth/google/connect/gmail/callback"
        with patch.object(google, "authorize_access_token", return_value={
            "userinfo": {"sub": "different-google-user"}, "refresh_token": "unrelated", "scope": SCOPES["gmail"],
        }):
            response = self.client.get(callback, follow_redirects=False)
            self.assertTrue(response.headers["location"].endswith("gmail-failed"))
        self.assertFalse(self.client.get("/api/integrations").json()["gmailConnected"])
        self.client.get("/api/auth/google/connect/gmail", follow_redirects=False)
        with patch.object(google, "authorize_access_token", return_value={
            "userinfo": {"sub": INBOX["mailboxId"]}, "refresh_token": "gmail-test", "scope": SCOPES["gmail"],
        }):
            response = self.client.get(callback, follow_redirects=False)
            self.assertTrue(response.headers["location"].endswith("?connection=gmail"))
        self.assertTrue(self.client.get("/api/integrations").json()["gmailConnected"])
        with connect(self.settings) as db:
            stored = db.execute("SELECT gmail_refresh FROM google_integrations").fetchone()["gmail_refresh"]
        self.assertNotIn(b"gmail-test", stored)
        self.assertEqual(token_cipher(self.settings).decrypt(stored), b"gmail-test")



class ProviderPayloadTests(unittest.TestCase):
    def test_html_links_survive_the_plain_text_alternative(self):
        mime = EmailMessage()
        mime["Subject"] = "Technical interview"
        mime.set_content("You are invited to interview.")
        mime.add_alternative('<p>Join <a href="https://meet.google.com/abc">here</a>.</p>', subtype="html")
        payload = {
            "id": "message-1", "threadId": "thread-1", "internalDate": "1795183200000",
            "raw": base64.urlsafe_b64encode(mime.as_bytes()).decode().rstrip("="),
        }
        decoded = gmail_message(payload)
        self.assertIn("You are invited", decoded["body"])
        self.assertIn("https://meet.google.com/abc", decoded["body"])
        self.assertEqual(decoded["threadId"], "thread-1")
