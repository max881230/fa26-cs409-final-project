import base64
from datetime import date, datetime, timedelta, timezone
from email import policy
from email.parser import BytesParser
from hashlib import sha256
from html import escape
from html.parser import HTMLParser
from urllib.parse import quote
from zoneinfo import ZoneInfo

from cryptography.fernet import Fernet


SCOPES = {
    "gmail": "https://www.googleapis.com/auth/gmail.readonly",
    "calendar": "https://www.googleapis.com/auth/calendar.events.owned",
}
GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me"
CALENDAR = "https://www.googleapis.com/calendar/v3/calendars/primary/events"


def token_cipher(settings):
    key = sha256(b"cs409-google-refresh:" + settings.oauth_session_secret.encode()).digest()
    return Fernet(base64.urlsafe_b64encode(key))


def access_token(http, settings, encrypted):
    refresh = token_cipher(settings).decrypt(bytes(encrypted)).decode()
    response = http.post("https://oauth2.googleapis.com/token", data={
        "client_id": settings.google_client_id, "client_secret": settings.google_client_secret,
        "grant_type": "refresh_token", "refresh_token": refresh,
    })
    response.raise_for_status()
    return response.json()["access_token"]


class EmailHTML(HTMLParser):
    def __init__(self):
        super().__init__()
        self.text = []
        self.links = []
        self.hidden = False

    def handle_starttag(self, tag, attrs):
        if tag in {"style", "script"}:
            self.hidden = True
        if not self.hidden and tag == "a":
            href = dict(attrs).get("href") or ""
            if href.lower().startswith(("https://", "http://")):
                self.links.append(href)
                self.text.append(f" {href} ")
        if tag in {"p", "br", "li", "div", "tr"}:
            self.text.append("\n")

    def handle_endtag(self, tag):
        if tag in {"style", "script"}:
            self.hidden = False

    def handle_data(self, data):
        if not self.hidden:
            self.text.append(data)


def decode_part(part):
    try:
        return part.get_content(errors="replace")
    except LookupError:
        return (part.get_payload(decode=True) or b"").decode(errors="replace")


def gmail_message(raw):
    encoded = raw["raw"]
    mime = BytesParser(policy=policy.default).parsebytes(
        base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)),
    )
    plain = mime.get_body(preferencelist=("plain",))
    html = mime.get_body(preferencelist=("html",))
    body = decode_part(plain) if plain else ""
    if html:
        parser = EmailHTML()
        parser.feed(decode_part(html))
        if body:
            links = [link for link in dict.fromkeys(parser.links) if link not in body]
            if links:
                body += "\n" + "\n".join(links)
        else:
            body = "".join(parser.text)
    return {
        "id": raw["id"], "threadId": raw.get("threadId"), "from": str(mime.get("From") or "Unknown sender"),
        "subject": str(mime.get("Subject") or ""), "body": body,
        "receivedAt": datetime.fromtimestamp(int(raw["internalDate"]) / 1000, timezone.utc)
            .isoformat().replace("+00:00", "Z"),
    }


class Gmail:
    def __init__(self, http, token):
        self.http = http
        self.headers = {"Authorization": f"Bearer {token}"}

    def get(self, path, params=None):
        return self.http.get(GMAIL + path, params=params, headers=self.headers)

    def discover(self, cursor):
        ids = []
        if cursor:
            params = {"startHistoryId": cursor, "historyTypes": "messageAdded", "labelId": "INBOX"}
            while True:
                response = self.get("/history", params)
                if response.status_code == 404:
                    break
                response.raise_for_status()
                page = response.json()
                ids.extend(item["message"]["id"] for item in page.get("history", [])
                           for item in item.get("messagesAdded", []))
                if not page.get("nextPageToken"):
                    return page["historyId"], ids
                params["pageToken"] = page["nextPageToken"]

        # Capture history before listing so arrivals during the initial scan are picked up.
        profile = self.get("/profile")
        profile.raise_for_status()
        cursor = profile.json()["historyId"]
        params = {
            "labelIds": "INBOX",
            "q": 'newer_than:15d {application applied applying interview assessment offer recruiting candidate '
                 'hiring "phone screen" "coding challenge" "next steps"}',
        }
        while True:
            response = self.get("/messages", params)
            response.raise_for_status()
            page = response.json()
            ids.extend(item["id"] for item in page.get("messages", []))
            if not page.get("nextPageToken"):
                return cursor, ids
            params["pageToken"] = page["nextPageToken"]

    def message(self, message_id):
        response = self.get("/messages/" + quote(message_id, safe=""), {"format": "raw"})
        if response.status_code == 404:
            return None
        response.raise_for_status()
        return gmail_message(response.json())


def calendar_payload(event, company):
    when = event["when"]
    if "date" in when:
        day = date.fromisoformat(when["date"])
        start = {"date": when["date"]}
        end = {"date": (day + timedelta(days=1)).isoformat()}
    else:
        zone = when["timeZone"]
        duration = timedelta(minutes=30 if event["kind"] == "Interview" else 1)
        finish = datetime.fromisoformat(when["startsAt"]).astimezone(timezone.utc) + duration
        start = {"dateTime": when["startsAt"], "timeZone": zone}
        end = {"dateTime": finish.astimezone(ZoneInfo(zone)).isoformat(), "timeZone": zone}
    label = "Meeting link" if event["kind"] == "Interview" else "Assessment link"
    url = event["url"]
    return {
        "summary": f"{company} · {event['title']}", "start": start, "end": end,
        "location": url or "", "description": f"{label}: {escape(url)}" if url else "",
    }


class Calendar:
    def __init__(self, http, token):
        self.http = http
        self.headers = {"Authorization": f"Bearer {token}"}

    def sync(self, account_id, event, company, external_id):
        stable_id = sha256(f"{account_id}:{event['id']}".encode()).hexdigest()
        payload = calendar_payload(event, company)
        path = CALENDAR + "/" + quote(external_id or stable_id, safe="")
        if external_id:
            response = self.http.put(path, headers=self.headers, json=payload)
            if response.status_code != 404:
                response.raise_for_status()
                return response.json()["id"]

        response = self.http.post(CALENDAR, headers=self.headers, json={"id": stable_id, **payload})
        if response.status_code == 409:
            # The provider may have applied an insert whose response never reached us.
            response = self.http.put(CALENDAR + "/" + stable_id, headers=self.headers, json=payload)
        response.raise_for_status()
        return response.json()["id"]
