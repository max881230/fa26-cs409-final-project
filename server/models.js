import { z } from "zod";
import { HttpError } from "./httpError.js";

export const STAGES = [
  "Saved",
  "Applied",
  "Interviewing",
  "Offered",
  "Rejected",
  "Withdrawn",
];
export const CAREER_LEVELS = ["", "Intern", "New Grad", "Experienced"];
export const ARRANGEMENTS = ["", "Remote", "Hybrid", "In person"];
export const MAX_NAME_LENGTH = 300;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?(Z|([+-])([01]\d|2[0-3]):([0-5]\d))$/;

function isValidCalendarDate(year, month, day) {
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function parseTimestamp(value) {
  if (typeof value !== "string" || value.endsWith("-00:00")) {
    throw new Error("Use an RFC 3339 timestamp with a known offset.");
  }
  const match = TIMESTAMP_RE.exec(value);
  if (!match) {
    throw new Error("Use an RFC 3339 timestamp with a known offset.");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) {
    throw new Error("Use an RFC 3339 timestamp with a known offset.");
  }

  let offsetMinutes = 0;
  if (match[8] !== "Z") {
    const sign = match[9] === "+" ? 1 : -1;
    offsetMinutes = sign * (Number(match[10]) * 60 + Number(match[11]));
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Use an RFC 3339 timestamp with a known offset.");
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
    throw new Error("Use a recognized IANA time zone.");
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

const StageSchema = z.enum(STAGES);
const CareerLevelSchema = z.enum(CAREER_LEVELS);
const ArrangementSchema = z.enum(ARRANGEMENTS);
const IdSchema = z.string().min(1).max(500);
const NameSchema = z.string().trim().min(1).max(MAX_NAME_LENGTH);
const SourceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);

export const DateOnlySchema = z
  .object({
    date: z.string().superRefine((value, ctx) => {
      const m = DATE_RE.exec(value);
      if (!m || !isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Use YYYY-MM-DD for a date-only deadline.",
        });
      }
    }),
  })
  .strict();

export const TimedSchema = z
  .object({
    startsAt: z.string(),
    timeZone: NameSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    let parsed;
    try {
      parsed = parseTimestamp(val.startsAt);
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: err.message });
      return;
    }

    let tzOffset;
    try {
      tzOffset = getTimeZoneOffsetMinutes(parsed.date, val.timeZone);
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: err.message });
      return;
    }

    if (tzOffset !== parsed.offsetMinutes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Offset must agree with the event time zone.",
      });
    }
  });

export const WhenSchema = z.union([DateOnlySchema, TimedSchema]);

export const PreferencesSchema = z
  .object({
    careerLevel: CareerLevelSchema.default(""),
    location: z.string().trim().max(200).default(""),
    workArrangement: ArrangementSchema.default(""),
  })
  .strict();

export const TrackListingSchema = z
  .object({
    stage: z.enum(["Saved", "Applied"]),
  })
  .strict();

export const SkipListingSchema = z
  .object({
    skipped: z.boolean(),
  })
  .strict();

export const EditApplicationSchema = z
  .object({
    stage: StageSchema.nullable().optional(),
    notes: z.string().max(20000).nullable().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      (val.stage === undefined || val.stage === null) &&
      (val.notes === undefined || val.notes === null)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Supply a stage or notes.",
      });
    }
  });

export const SourceSchema = z
  .object({
    mailboxId: SourceIdSchema,
    messageId: SourceIdSchema,
  })
  .strict();

export const NewApplicationSchema = z
  .object({
    company: NameSchema,
    role: NameSchema,
  })
  .strict();

const HttpUrlSchema = z.string().superRefine((value, ctx) => {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error();
    }
  } catch {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Invalid HTTP URL.",
    });
  }
});

export const EventProposalSchema = z
  .object({
    action: z.enum(["create", "replace"]),
    replacesEventId: IdSchema.nullable(),
    title: NameSchema,
    kind: z.enum(["Interview", "Deadline"]),
    when: WhenSchema.nullable(),
    url: HttpUrlSchema.nullable(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.action === "create" && val.replacesEventId !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A new event has no replacement target.",
      });
    }
    if (val.kind === "Interview" && val.when && "date" in val.when) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "An interview requires a time and time zone.",
      });
    }
  });

export const RecordSuggestionSchema = z
  .object({
    source: SourceSchema,
    appId: IdSchema.nullable(),
    candidateAppIds: z.array(IdSchema).max(100).default([]),
    newApplication: NewApplicationSchema.nullable().default(null),
    title: NameSchema,
    from: NameSchema,
    excerpt: z.string().min(1).max(10000),
    receivedAt: z.string().superRefine((value, ctx) => {
      if (!value.endsWith("Z")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Use UTC for the message receipt time.",
        });
        return;
      }
      try {
        parseTimestamp(value);
      } catch (err) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: err.message });
      }
    }),
    suggestedStage: StageSchema.nullable(),
    event: EventProposalSchema.nullable(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.candidateAppIds.length > 0 && val.appId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Candidates apply to unresolved suggestions.",
      });
    }
    if (val.candidateAppIds.length !== new Set(val.candidateAppIds).size) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Candidate application IDs must be unique.",
      });
    }
    if (
      val.newApplication &&
      (val.appId || val.candidateAppIds.length > 0 || val.event)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "New applications are proposed by unmatched, stage-only receipts.",
      });
    }
    if (val.event && val.event.replacesEventId && !val.appId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A resolved event target requires a matched application.",
      });
    }
  });

const DecisionBaseSchema = z
  .object({
    status: z.enum(["accepted", "ignored"]),
    stage: StageSchema.nullable().optional(),
    appId: IdSchema.nullable().optional(),
    createApplication: z.literal(true).nullable().optional(),
    manualApplication: NewApplicationSchema.nullable().optional(),
    replacesEventId: IdSchema.nullable().optional(),
    when: WhenSchema.nullable().optional(),
  })
  .strict();

export function parseBody(schema, rawBody) {
  const result = schema.safeParse(rawBody);
  if (!result.success) {
    throw new HttpError(422, result.error.issues);
  }
  return result.data;
}

export function parseDecision(rawBody) {
  const parsed = parseBody(DecisionBaseSchema, rawBody);
  const fieldsSet = new Set(
    rawBody && typeof rawBody === "object" ? Object.keys(rawBody) : []
  );

  if (parsed.status === "ignored" && (fieldsSet.size !== 1 || !fieldsSet.has("status"))) {
    throw new HttpError(422, [
      { message: "An ignore decision takes only its status." },
    ]);
  }
  if (parsed.status === "accepted" && !parsed.stage) {
    throw new HttpError(422, [{ message: "Choose a stage to confirm." }]);
  }
  const targetCount = [
    parsed.appId,
    parsed.createApplication,
    parsed.manualApplication,
  ].filter(Boolean).length;
  if (targetCount > 1) {
    throw new HttpError(422, [
      { message: "Select an application or confirm a new one." },
    ]);
  }

  return {
    status: parsed.status,
    stage: parsed.stage ?? null,
    appId: parsed.appId ?? null,
    createApplication: parsed.createApplication ?? null,
    manualApplication: parsed.manualApplication ?? null,
    replacesEventId: parsed.replacesEventId ?? null,
    when: parsed.when ?? null,
  };
}