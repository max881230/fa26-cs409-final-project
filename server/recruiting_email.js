/** Turn a recruiting email and a model proposal into a pending suggestion. */

export const STAGES = [
  "Saved",
  "Applied",
  "Interviewing",
  "Offered",
  "Rejected",
  "Withdrawn",
];

const SOURCE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d+))?(Z|([+-])([01]\d|2[0-3]):([0-5]\d))$/;
const LINK = /https?:\/\/[^\s<>"']+/gi;

function isValidCalendarDate(year, month, day) {
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function parseTimestamp(value) {
  if (typeof value !== "string") {
    throw new Error("Expected an RFC 3339 timestamp with an offset");
  }
  const match = TIMESTAMP.exec(value);
  if (!match) {
    throw new Error("Expected an RFC 3339 timestamp with an offset");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) {
    throw new Error("Expected an RFC 3339 timestamp with an offset");
  }

  let offsetMinutes = 0;
  if (match[8] !== "Z") {
    const sign = match[9] === "+" ? 1 : -1;
    offsetMinutes = sign * (Number(match[10]) * 60 + Number(match[11]));
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Expected an RFC 3339 timestamp with an offset");
  }
  return { date, offsetMinutes };
}

function getTimeZoneOffsetMinutes(date, timeZone) {
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    throw new Error("Expected an IANA time zone");
  }

  const parts = Object.fromEntries(
    formatter
      .formatToParts(date)
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, Number(p.value)])
  );
  const asUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  const utcSecondsMs = Math.floor(date.getTime() / 1000) * 1000;
  return Math.round((asUtcMs - utcSecondsMs) / 60000);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateWhen(when, kind) {
  if (isPlainObject(when)) {
    const keys = Object.keys(when);
    if (keys.length === 1 && keys[0] === "date" && kind === "Deadline") {
      const value = when.date;
      const m = typeof value === "string" ? DATE_RE.exec(value) : null;
      if (m && isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) {
        return when;
      }
      throw new Error(
        "Expected a date-only deadline or a timed event with a time zone"
      );
    }
  }

  if (
    !isPlainObject(when) ||
    Object.keys(when).length !== 2 ||
    !("startsAt" in when) ||
    !("timeZone" in when)
  ) {
    throw new Error(
      "Expected a date-only deadline or a timed event with a time zone"
    );
  }

  const startsAt = parseTimestamp(when.startsAt);
  const timeZone = when.timeZone;
  if (typeof timeZone !== "string" || !timeZone) {
    throw new Error("Expected an IANA time zone");
  }

  const localOffset = getTimeZoneOffsetMinutes(startsAt.date, timeZone);
  if (
    startsAt.offsetMinutes !== localOffset ||
    when.startsAt.endsWith("-00:00")
  ) {
    throw new Error("Event offset does not agree with its time zone");
  }
  return when;
}

function requireText(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Expected nonempty text");
  }
  return value.trim();
}

export function validateExtraction(raw, emailText) {
  const allowedTop = new Set([
    "company",
    "role",
    "title",
    "suggestedStage",
    "isApplicationReceipt",
    "event",
  ]);
  if (
    !isPlainObject(raw) ||
    Object.keys(raw).some((k) => !allowedTop.has(k))
  ) {
    throw new Error("Unexpected model output fields");
  }

  const stage = raw.suggestedStage ?? null;
  if (stage !== null && !STAGES.includes(stage)) {
    throw new Error("Unknown application stage");
  }

  const extraction = {
    company:
      raw.company !== undefined && raw.company !== null
        ? requireText(raw.company)
        : null,
    role:
      raw.role !== undefined && raw.role !== null ? requireText(raw.role) : null,
    title: requireText(raw.title),
    suggestedStage: stage,
  };

  const receipt = raw.isApplicationReceipt ?? false;
  const event = raw.event ?? null;
  if (
    typeof receipt !== "boolean" ||
    (receipt && (stage !== "Applied" || event !== null))
  ) {
    throw new Error("Invalid application receipt");
  }
  extraction.isApplicationReceipt = receipt;
  extraction.event = null;
  if (event === null) {
    return extraction;
  }

  const allowedEvent = new Set([
    "action",
    "title",
    "kind",
    "when",
    "url",
    "originalWhen",
  ]);
  if (
    !isPlainObject(event) ||
    Object.keys(event).some((k) => !allowedEvent.has(k))
  ) {
    throw new Error("Unexpected model event fields");
  }

  const { action, kind } = event;
  if (
    (action !== "create" && action !== "replace") ||
    (kind !== "Interview" && kind !== "Deadline")
  ) {
    throw new Error("Unsupported event type or action");
  }

  const originalWhen = event.originalWhen ?? null;
  if (originalWhen !== null) {
    if (action !== "replace") {
      throw new Error("Only replacements can identify an original time");
    }
    validateWhen(originalWhen, kind);
  }

  let url = event.url ?? null;
  if (url !== null) {
    url = requireText(url);
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("Expected an HTTP(S) link from the source message");
    }
    const links = emailText.match(LINK) || [];
    const linkMatches = links.some(
      (link) => url === link || url === link.replace(/[.,;!?)\]}]+$/, "")
    );
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.hostname ||
      parsed.username !== "" ||
      !linkMatches
    ) {
      throw new Error("Expected an HTTP(S) link from the source message");
    }
  }

  const when = event.when ?? null;
  extraction.event = {
    action,
    kind,
    title: requireText(event.title),
    when: when !== null ? validateWhen(when, kind) : null,
    url,
    originalWhen,
  };
  return extraction;
}

function identity(value) {
  return value.toLowerCase().trim().split(/\s+/).join(" ");
}

function sameWhen(left, right) {
  if ("startsAt" in left && "startsAt" in right) {
    return (
      parseTimestamp(left.startsAt).date.getTime() ===
      parseTimestamp(right.startsAt).date.getTime()
    );
  }
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every((k) => left[k] === right[k])
  );
}

export async function recordMessage(mailboxId, message, extract, operations) {
  const messageId = message.id;
  if (
    typeof mailboxId !== "string" ||
    typeof messageId !== "string" ||
    !SOURCE_ID.test(mailboxId) ||
    !SOURCE_ID.test(messageId)
  ) {
    throw new Error("Invalid message source identity");
  }

  const receivedAt = message.receivedAt;
  parseTimestamp(receivedAt);
  if (!receivedAt.endsWith("Z")) {
    throw new Error("Message receipt time must be in UTC");
  }

  const sender = requireText(message.from);
  const subject = message.subject.trim();
  const body = message.body.trim();

  // The adapter receives message text as fields and has no workspace operations.
  const rawExtraction = await extract({
    from: sender,
    receivedAt,
    subject,
    body,
  });
  const extraction = validateExtraction(rawExtraction, `${subject}\n${body}`);

  const { company, role } = extraction;
  const { applications } = await operations.listApplications();
  const candidates = applications.filter(
    (app) =>
      company &&
      identity(app.company) === identity(company) &&
      (!role || identity(app.role) === identity(role))
  );
  const matched = role && candidates.length === 1 ? candidates[0] : null;

  const suggestion = {
    source: { mailboxId, messageId },
    appId: matched ? matched.id : null,
    title: extraction.title,
    from: sender,
    excerpt: (body || subject).slice(0, 500),
    receivedAt,
    suggestedStage: extraction.suggestedStage,
    event: null,
  };
  if (candidates.length > 0 && !matched) {
    suggestion.candidateAppIds = candidates.map((app) => app.id);
  }
  if (
    candidates.length === 0 &&
    company &&
    role &&
    extraction.isApplicationReceipt
  ) {
    suggestion.newApplication = { company, role };
  }

  if (extraction.event) {
    const { originalWhen, ...event } = extraction.event;
    let targets = [];
    if (matched && event.action === "replace" && originalWhen) {
      targets = matched.events
        .filter(
          (item) =>
            item.kind === event.kind && sameWhen(item.when, originalWhen)
        )
        .map((item) => item.id);
    }
    event.replacesEventId = targets.length === 1 ? targets[0] : null;
    suggestion.event = event;
  }

  return {
    extraction,
    suggestion,
    recorded: await operations.recordSuggestion(suggestion),
  };
}