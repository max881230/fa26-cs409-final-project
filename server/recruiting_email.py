"""Turn a recruiting email and a model proposal into a pending suggestion."""

import re
from datetime import date, datetime
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


STAGES = ("Saved", "Applied", "Interviewing", "Offered", "Rejected", "Withdrawn")
SOURCE_ID = re.compile(r"[A-Za-z0-9_-]+")
TIMESTAMP = re.compile(
    r"\d{4}-\d{2}-\d{2}T\d{2}:[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:[0-5]\d)"
)
LINK = re.compile(r"""https?://[^\s<>"']+""", re.IGNORECASE)


def parse_timestamp(value):
    if not isinstance(value, str) or not TIMESTAMP.fullmatch(value):
        raise ValueError("Expected an RFC 3339 timestamp with an offset")
    return datetime.fromisoformat(value)


def validate_when(when, kind):
    if isinstance(when, dict) and when.keys() == {"date"} and kind == "Deadline":
        value = when["date"]
        if isinstance(value, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
            date.fromisoformat(value)
            return when
    if not isinstance(when, dict) or when.keys() != {"startsAt", "timeZone"}:
        raise ValueError("Expected a date-only deadline or a timed event with a time zone")
    starts_at = parse_timestamp(when["startsAt"])
    time_zone = when["timeZone"]
    if not isinstance(time_zone, str) or not time_zone:
        raise ValueError("Expected an IANA time zone")
    try:
        local = starts_at.astimezone(ZoneInfo(time_zone))
    except ZoneInfoNotFoundError as error:
        raise ValueError("Expected an IANA time zone") from error
    if starts_at.utcoffset() != local.utcoffset() or when["startsAt"].endswith("-00:00"):
        raise ValueError("Event offset does not agree with its time zone")
    return when


def _text(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Expected nonempty text")
    return value.strip()


def validate_extraction(raw, email_text):
    allowed = {"company", "role", "title", "suggestedStage", "isApplicationReceipt", "event"}
    if not isinstance(raw, dict) or raw.keys() - allowed:
        raise ValueError("Unexpected model output fields")
    stage = raw.get("suggestedStage")
    if stage is not None and stage not in STAGES:
        raise ValueError("Unknown application stage")
    extraction = {
        key: _text(raw[key]) if raw.get(key) is not None else None
        for key in ("company", "role")
    }
    extraction["title"] = _text(raw.get("title"))
    extraction["suggestedStage"] = stage
    receipt = raw.get("isApplicationReceipt", False)
    event = raw.get("event")
    if not isinstance(receipt, bool) or (receipt and (stage != "Applied" or event is not None)):
        raise ValueError("Invalid application receipt")
    extraction["isApplicationReceipt"] = receipt
    extraction["event"] = None
    if event is None:
        return extraction

    allowed = {"action", "title", "kind", "when", "url", "originalWhen"}
    if not isinstance(event, dict) or event.keys() - allowed:
        raise ValueError("Unexpected model event fields")
    action = event.get("action")
    kind = event.get("kind")
    if action not in ("create", "replace") or kind not in ("Interview", "Deadline"):
        raise ValueError("Unsupported event type or action")
    original_when = event.get("originalWhen")
    if original_when is not None:
        if action != "replace":
            raise ValueError("Only replacements can identify an original time")
        validate_when(original_when, kind)
    url = event.get("url")
    if url is not None:
        url = _text(url)
        parsed = urlsplit(url)
        if (
            parsed.scheme not in ("http", "https")
            or not parsed.hostname
            or parsed.username is not None
            or not any(url in (link, link.rstrip(".,;!?)]}")) for link in LINK.findall(email_text))
        ):
            raise ValueError("Expected an HTTP(S) link from the source message")
    when = event.get("when")
    extraction["event"] = {
        "action": action,
        "kind": kind,
        "title": _text(event.get("title")),
        "when": validate_when(when, kind) if when is not None else None,
        "url": url,
        "originalWhen": original_when,
    }
    return extraction


def _identity(value):
    return " ".join(value.casefold().split())


def _same_when(left, right):
    if "startsAt" in left and "startsAt" in right:
        return parse_timestamp(left["startsAt"]) == parse_timestamp(right["startsAt"])
    return left == right


def record_message(mailbox_id, message, extract, operations):
    """Read the session's workspace and record a proposal for an explicit decision."""
    message_id = message["id"]
    if not all(isinstance(value, str) and SOURCE_ID.fullmatch(value) for value in (mailbox_id, message_id)):
        raise ValueError("Invalid message source identity")
    received_at = message["receivedAt"]
    parse_timestamp(received_at)
    if not received_at.endswith("Z"):
        raise ValueError("Message receipt time must be in UTC")
    sender = _text(message["from"])
    subject, body = message["subject"].strip(), message["body"].strip()
    # The adapter receives message text as fields and has no workspace operations.
    extraction = validate_extraction(
        extract({"from": sender, "receivedAt": received_at, "subject": subject, "body": body}),
        f"{subject}\n{body}",
    )

    company, role = extraction["company"], extraction["role"]
    candidates = [
        app for app in operations.list_applications()["applications"]
        if company and _identity(app["company"]) == _identity(company)
        and (not role or _identity(app["role"]) == _identity(role))
    ]
    matched = candidates[0] if role and len(candidates) == 1 else None
    suggestion = {
        "source": {"mailboxId": mailbox_id, "messageId": message_id},
        "appId": matched["id"] if matched else None,
        "title": extraction["title"],
        "from": sender,
        "excerpt": (body or subject)[:500],
        "receivedAt": received_at,
        "suggestedStage": extraction["suggestedStage"],
        "event": None,
    }
    if candidates and not matched:
        suggestion["candidateAppIds"] = [app["id"] for app in candidates]
    if not candidates and company and role and extraction["isApplicationReceipt"]:
        suggestion["newApplication"] = {"company": company, "role": role}

    # The record contract requires a schedule for an event proposal.
    if extraction["event"] and extraction["event"]["when"] is not None:
        event = extraction["event"].copy()
        original_when = event.pop("originalWhen")
        targets = []
        if matched and event["action"] == "replace" and original_when:
            targets = [
                item["id"] for item in matched["events"]
                if item["kind"] == event["kind"] and _same_when(item["when"], original_when)
            ]
        event["replacesEventId"] = targets[0] if len(targets) == 1 else None
        suggestion["event"] = event

    return {
        "extraction": extraction,
        "suggestion": suggestion,
        "recorded": operations.record_suggestion(suggestion),
    }
