import crypto from "node:crypto";
import { Parser as HtmlParser } from "htmlparser2";
import { simpleParser } from "mailparser";

export const SCOPES = {
  gmail: "https://www.googleapis.com/auth/gmail.readonly",
  calendar: "https://www.googleapis.com/auth/calendar.events.owned",
};

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const CALENDAR =
  "https://www.googleapis.com/calendar/v3/calendars/primary/events";

export class HttpClientError extends Error {
  constructor(status, message) {
    super(message || `HTTP ${status}`);
    this.name = "HttpClientError";
    this.status = status;
  }
}

export class InvalidTokenError extends Error {
  constructor(message = "Invalid Fernet token.") {
    super(message);
    this.name = "InvalidTokenError";
  }
}

// Standard Fernet (v0x80: AES-128-CBC + HMAC-SHA256) compatible with Python's cryptography.fernet
export function tokenCipher(settings) {
  const key = crypto
    .createHash("sha256")
    .update(Buffer.concat([Buffer.from("cs409-google-refresh:"), Buffer.from(settings.oauthSessionSecret, "utf8")]))
    .digest();
  const signingKey = key.subarray(0, 16);
  const encryptionKey = key.subarray(16, 32);

  return {
    encrypt(plaintext) {
      const data = Buffer.isBuffer(plaintext)
        ? plaintext
        : Buffer.from(String(plaintext), "utf8");
      const version = Buffer.from([0x80]);
      const timestamp = Buffer.alloc(8);
      timestamp.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
      const iv = crypto.randomBytes(16);

      const cipher = crypto.createCipheriv("aes-128-cbc", encryptionKey, iv);
      const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);

      const body = Buffer.concat([version, timestamp, iv, ciphertext]);
      const hmac = crypto
        .createHmac("sha256", signingKey)
        .update(body)
        .digest();
      const raw = Buffer.concat([body, hmac]);

      const b64 = raw
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
      return Buffer.from(b64, "ascii");
    },

    decrypt(token) {
      try {
        const b64 = (Buffer.isBuffer(token) ? token.toString("ascii") : String(token))
          .replace(/-/g, "+")
          .replace(/_/g, "/");
        const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
        const raw = Buffer.from(padded, "base64");
        if (raw.length < 1 + 8 + 16 + 16 + 32 || raw[0] !== 0x80) {
          throw new InvalidTokenError();
        }
        const body = raw.subarray(0, raw.length - 32);
        const sig = raw.subarray(raw.length - 32);
        const expected = crypto
          .createHmac("sha256", signingKey)
          .update(body)
          .digest();
        if (!crypto.timingSafeEqual(sig, expected)) {
          throw new InvalidTokenError();
        }
        const iv = raw.subarray(9, 25);
        const ciphertext = raw.subarray(25, raw.length - 32);
        const decipher = crypto.createDecipheriv("aes-128-cbc", encryptionKey, iv);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      } catch (err) {
        if (err instanceof InvalidTokenError) throw err;
        throw new InvalidTokenError();
      }
    },
  };
}

export async function httpRequest(fetchImpl, url, options = {}) {
  let res;
  try {
    res = await fetchImpl(url, {
      ...options,
      signal: options.signal ?? AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new HttpClientError(0, err.message);
  }
  return res;
}

export async function accessToken(fetchImpl, settings, encrypted) {
  const refresh = tokenCipher(settings).decrypt(encrypted).toString("utf8");
  const body = new URLSearchParams({
    client_id: settings.googleClientId,
    client_secret: settings.googleClientSecret,
    grant_type: "refresh_token",
    refresh_token: refresh,
  });
  const res = await httpRequest(fetchImpl, "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    throw new HttpClientError(res.status, `OAuth token refresh failed (${res.status})`);
  }
  const data = await res.json();
  return data.access_token;
}

function parseEmailHtml(html) {
  const text = [];
  const links = [];
  let hidden = false;

  const parser = new HtmlParser(
    {
      onopentag(tag, attribs) {
        if (tag === "style" || tag === "script") {
          hidden = true;
        }
        if (!hidden && tag === "a") {
          const href = attribs.href || "";
          if (/^https?:\/\//i.test(href)) {
            links.push(href);
            text.push(` ${href} `);
          }
        }
        if (tag === "p" || tag === "br" || tag === "li" || tag === "div" || tag === "tr") {
          text.push("\n");
        }
      },
      onclosetag(tag) {
        if (tag === "style" || tag === "script") {
          hidden = false;
        }
      },
      ontext(data) {
        if (!hidden) {
          text.push(data);
        }
      },
    },
    { decodeEntities: true }
  );
  parser.write(html);
  parser.end();

  return { text: text.join(""), links };
}

export async function gmailMessage(raw) {
  const b64 = raw.raw.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const parsed = await simpleParser(Buffer.from(padded, "base64"));

  let body = parsed.text || "";
  if (typeof parsed.html === "string" && parsed.html.length > 0) {
    const { text, links } = parseEmailHtml(parsed.html);
    if (body) {
      const uniqueLinks = [...new Set(links)].filter((link) => !body.includes(link));
      if (uniqueLinks.length > 0) {
        body += "\n" + uniqueLinks.join("\n");
      }
    } else {
      body = text;
    }
  }

  return {
    id: raw.id,
    threadId: raw.threadId ?? null,
    from: parsed.from?.text || "Unknown sender",
    subject: parsed.subject || "",
    body,
    receivedAt: new Date(Number(raw.internalDate)).toISOString(),
  };
}

export class Gmail {
  constructor(fetchImpl, token) {
    this.fetchImpl = fetchImpl;
    this.headers = { Authorization: `Bearer ${token}` };
  }

  async get(path, params = null) {
    const url = new URL(GMAIL + path);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) {
          url.searchParams.set(k, String(v));
        }
      }
    }
    return httpRequest(this.fetchImpl, url.toString(), {
      method: "GET",
      headers: this.headers,
    });
  }

  async discover(cursor) {
    const ids = [];
    if (cursor) {
      const params = {
        startHistoryId: cursor,
        historyTypes: "messageAdded",
        labelId: "INBOX",
      };
      while (true) {
        const res = await this.get("/history", params);
        if (res.status === 404) break;
        if (!res.ok) throw new HttpClientError(res.status);
        const page = await res.json();
        for (const item of page.history || []) {
          for (const added of item.messagesAdded || []) {
            ids.push(added.message.id);
          }
        }
        if (!page.nextPageToken) {
          return [page.historyId, ids];
        }
        params.pageToken = page.nextPageToken;
      }
    }

    // Capture history before listing so arrivals during the initial scan are picked up.
    const profileRes = await this.get("/profile");
    if (!profileRes.ok) throw new HttpClientError(profileRes.status);
    const profile = await profileRes.json();
    const nextCursor = profile.historyId;

    const params = {
      labelIds: "INBOX",
      q:
        'newer_than:15d {application applied applying interview assessment offer recruiting candidate ' +
        'hiring "phone screen" "coding challenge" "next steps"}',
    };
    while (true) {
      const res = await this.get("/messages", params);
      if (!res.ok) throw new HttpClientError(res.status);
      const page = await res.json();
      for (const item of page.messages || []) {
        ids.push(item.id);
      }
      if (!page.nextPageToken) {
        return [nextCursor, ids];
      }
      params.pageToken = page.nextPageToken;
    }
  }

  async message(messageId) {
    const res = await this.get(`/messages/${encodeURIComponent(messageId)}`, {
      format: "raw",
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new HttpClientError(res.status);
    return gmailMessage(await res.json());
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function formatDateTimeInZone(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(
    formatter
      .formatToParts(date)
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, p.value])
  );
  const asUtcMs = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  const utcSecMs = Math.floor(date.getTime() / 1000) * 1000;
  const offsetMin = Math.round((asUtcMs - utcSecMs) / 60000);
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const hh = String(Math.floor(absMin / 60)).padStart(2, "0");
  const mm = String(absMin % 60).padStart(2, "0");

  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${sign}${hh}:${mm}`;
}

export function calendarPayload(event, company) {
  const when = event.when;
  let start;
  let end;

  if ("date" in when) {
    const [y, m, d] = when.date.split("-").map(Number);
    const nextDay = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    start = { date: when.date };
    end = { date: nextDay };
  } else {
    const zone = when.timeZone;
    const durationMs = (event.kind === "Interview" ? 30 : 1) * 60 * 1000;
    const finish = new Date(new Date(when.startsAt).getTime() + durationMs);
    start = { dateTime: when.startsAt, timeZone: zone };
    end = { dateTime: formatDateTimeInZone(finish, zone), timeZone: zone };
  }

  const label = event.kind === "Interview" ? "Meeting link" : "Assessment link";
  const url = event.url;
  return {
    summary: `${company} · ${event.title}`,
    start,
    end,
    location: url || "",
    description: url ? `${label}: ${escapeHtml(url)}` : "",
  };
}

export class Calendar {
  constructor(fetchImpl, token) {
    this.fetchImpl = fetchImpl;
    this.headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
  }

  async sync(accountId, event, company, externalId) {
    const stableId = crypto
      .createHash("sha256")
      .update(`${accountId}:${event.id}`)
      .digest("hex");
    const payload = calendarPayload(event, company);
    const targetPath = `${CALENDAR}/${encodeURIComponent(externalId || stableId)}`;

    if (externalId) {
      const res = await httpRequest(this.fetchImpl, targetPath, {
        method: "PUT",
        headers: this.headers,
        body: JSON.stringify(payload),
      });
      if (res.status !== 404) {
        if (!res.ok) throw new HttpClientError(res.status);
        return (await res.json()).id;
      }
    }

    let res = await httpRequest(this.fetchImpl, CALENDAR, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ id: stableId, ...payload }),
    });
    if (res.status === 409) {
      // The provider may have applied an insert whose response never reached us.
      res = await httpRequest(this.fetchImpl, `${CALENDAR}/${stableId}`, {
        method: "PUT",
        headers: this.headers,
        body: JSON.stringify(payload),
      });
    }
    if (!res.ok) throw new HttpClientError(res.status);
    return (await res.json()).id;
  }
}