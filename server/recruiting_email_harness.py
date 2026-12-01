"""Inspect the shared recruiting inbox using local, deterministic adapters."""

import json
from copy import deepcopy
from pathlib import Path

from .recruiting_email import STAGES, record_message, validate_when


FIXTURES = Path(__file__).resolve().parents[1] / "tests" / "fixtures"
INBOX = json.loads((FIXTURES / "email-update-cases.json").read_text(encoding="utf-8"))
MODEL = json.loads((FIXTURES / "recruiting-email-model.json").read_text(encoding="utf-8"))


def fixture_model(message):
    return deepcopy(MODEL[message["subject"]])


class MemoryOperations:
    """The shared lookup, record, and decision operations for one fixture user."""

    def __init__(self, applications):
        self.applications = {app["id"]: deepcopy(app) for app in applications}
        self.suggestions = {}
        self.decisions = {}
        self.history = []

    def list_applications(self):
        return {"applications": deepcopy(list(self.applications.values()))}

    def record_suggestion(self, suggestion):
        source = suggestion["source"]
        key = f'gmail:{source["mailboxId"]}:{source["messageId"]}'
        if key not in self.suggestions:
            self.suggestions[key] = deepcopy(suggestion)
        return {"id": key, "status": self.decisions.get(key, {}).get("status", "pending")}

    def decide(self, key, decision):
        if key in self.decisions:
            return deepcopy(self.decisions[key])
        suggestion = self.suggestions[key]
        app_id = suggestion["appId"]
        result = {
            "id": key, "status": decision["status"], "appId": app_id,
            "confirmedStage": None, "event": None,
        }
        if decision == {"status": "ignored"}:
            self.decisions[key] = result
            return deepcopy(result)

        stage = decision.get("stage")
        if decision["status"] != "accepted" or stage not in STAGES:
            raise ValueError("Expected an accept or ignore decision")
        proposal = suggestion["event"]
        allowed = {"status", "stage", "appId", "createApplication"}
        if proposal:
            allowed.add("when")
            if proposal["action"] == "replace":
                allowed.add("replacesEventId")
        if decision.keys() - allowed:
            raise ValueError("Decision cannot change those fields")

        if decision.get("createApplication"):
            if "newApplication" not in suggestion or "appId" in decision:
                raise ValueError("Choose a proposed new application or an existing application")
            proposed = suggestion["newApplication"]
            if any(
                all(app[field].strip().lower() == proposed[field].strip().lower() for field in ("company", "role"))
                for app in self.applications.values()
            ):
                raise ValueError("This role is already tracked. Select an existing application.")
            app_id = f"app:{key}"
            app = {"id": app_id, **proposed, "events": []}
        else:
            app_id = decision.get("appId") or app_id
            if app_id not in self.applications:
                raise ValueError("Choose an application from the workspace")
            app = self.applications[app_id].copy()

        if proposal:
            when = validate_when(decision.get("when", proposal["when"]), proposal["kind"])
            target = None
            if proposal["action"] == "replace":
                target_id = decision.get("replacesEventId") or proposal["replacesEventId"]
                target = next(
                    (event for event in app["events"] if event["id"] == target_id), None
                )
                if target is None or target["kind"] != proposal["kind"]:
                    raise ValueError("Choose an original event of the same kind")
            event = {
                "id": target["id"] if target else f"event:{key}",
                "title": proposal["title"],
                "kind": proposal["kind"],
                "when": deepcopy(when),
                "url": target["url"] if target and proposal["url"] is None else proposal["url"],
            }
            app["events"] = [item for item in app["events"] if item["id"] != event["id"]] + [event]
            result["event"] = event

        app["stage"] = stage
        result.update(appId=app_id, confirmedStage=stage)
        self.applications[app_id] = app
        self.history.append({"suggestionId": key, "appId": app_id, "stage": stage})
        self.decisions[key] = result
        return deepcopy(result)


def run_fixture_inbox():
    operations = MemoryOperations(INBOX["applications"])
    messages = {}
    outcomes = []
    for case in INBOX["cases"]:
        name = case["name"]
        message = messages[case["replayOf"]] if "replayOf" in case else case["message"]
        messages[name] = message
        outcome = record_message(INBOX["mailboxId"], message, fixture_model, operations)
        outcome["name"] = name
        outcome["decided"] = operations.decide(outcome["recorded"]["id"], case["decision"])
        outcome["applicationChanges"] = len(operations.history)
        outcomes.append(outcome)
    return outcomes, operations


if __name__ == "__main__":
    outcomes, operations = run_fixture_inbox()
    print(json.dumps({"cases": outcomes, **operations.list_applications()}, indent=2))
