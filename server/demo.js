import { replaceListings } from "./discovery.js";
import { recordSuggestion } from "./email_updates.js";
import { parseBody, RecordSuggestionSchema } from "./models.js";
import { trackListing } from "./workspace.js";

export const PROFILE = {
  name: "UIUC CS undergraduate",
  preferences: {
    careerLevel: "New Grad",
    location: "San Francisco",
    workArrangement: "Hybrid",
  },
};

const DEMO_ROLES = [
  ["asana", "Asana", "Software Engineer, New Grad", "New Grad", "San Francisco, CA", "Hybrid", "https://asana.com/jobs"],
  ["figma", "Figma", "Software Engineer, New Grad", "New Grad", "San Francisco, CA", "Hybrid", "https://www.figma.com/careers/"],
  ["notion", "Notion", "Frontend Engineer, New Grad", "New Grad", "San Francisco, CA", "Hybrid", "https://www.notion.com/careers"],
  ["stripe", "Stripe", "Software Engineer, New Grad", "New Grad", "New York, NY", "Hybrid", "https://stripe.com/jobs"],
  ["linear", "Linear", "Product Engineer, New Grad", "New Grad", "United States", "Remote", "https://linear.app/careers"],
  ["google", "Google", "Software Engineer, Early Career", "New Grad", "Mountain View, CA", "Hybrid", "https://www.google.com/about/careers/applications/"],
  ["microsoft", "Microsoft", "Software Engineer, University Graduate", "New Grad", "Redmond, WA", "Hybrid", "https://careers.microsoft.com/"],
  ["nvidia", "NVIDIA", "Systems Software Engineer, New Grad", "New Grad", "Santa Clara, CA", "In person", "https://www.nvidia.com/en-us/about-nvidia/careers/"],
  ["meta", "Meta", "Software Engineer, University Grad", "New Grad", "Menlo Park, CA", "In person", "https://www.metacareers.com/"],
  ["datadog", "Datadog", "Backend Engineer Intern", "Intern", "New York, NY", "In person", "https://careers.datadoghq.com/"],
  ["canva", "Canva", "Frontend Engineer Intern", "Intern", "San Francisco, CA", "Hybrid", "https://www.lifeatcanva.com/"],
  ["github", "GitHub", "Software Engineer Intern", "Intern", "United States", "Remote", "https://www.github.careers/"],
  ["cloudflare", "Cloudflare", "Software Engineer, Developer Platform", "Experienced", "Austin, TX", "Hybrid", "https://www.cloudflare.com/careers/"],
  ["dropbox", "Dropbox", "Backend Software Engineer", "Experienced", "United States", "Remote", "https://jobs.dropbox.com/"],
];

export async function loadDemoListings(db) {
  const listings = DEMO_ROLES.map(
    ([key, company, role, level, location, arrangement, url]) => ({
      id: `demo:${key}`,
      company,
      role,
      type: level,
      location,
      workArrangement: arrangement,
      applyUrl: url,
    })
  );
  await replaceListings(db, "demo", listings);
}

function chicagoTime(dateTime) {
  return { startsAt: `${dateTime}:00-06:00`, timeZone: "America/Chicago" };
}

export async function resetDemoWorkspace(db, user) {
  const accountId = user.id;
  await db.query("DELETE FROM email_updates WHERE account_id = $1", [accountId]);
  await db.query("DELETE FROM skips WHERE account_id = $1", [accountId]);
  await db.query("DELETE FROM applications WHERE account_id = $1", [accountId]);
  await db.query("UPDATE accounts SET preferences = $1::jsonb WHERE id = $2", [
    JSON.stringify(PROFILE.preferences),
    accountId,
  ]);
  await seedDemoWorkspace(db, user);
}

export async function seedDemoWorkspace(db, user) {
  const { rows: existingListings } = await db.query(
    "SELECT 1 FROM listings WHERE source = 'demo' LIMIT 1"
  );
  if (existingListings.length === 0) {
    await loadDemoListings(db);
  }

  for (const [key, stage] of [
    ["figma", "Applied"],
    ["notion", "Interviewing"],
    ["stripe", "Applied"],
    ["linear", "Saved"],
  ]) {
    await trackListing(db, user, `demo:${key}`, stage === "Saved" ? "Saved" : "Applied");
    await db.query(
      "UPDATE applications SET stage = $1 WHERE account_id = $2 AND id = $3",
      [stage, user.id, `demo:${key}`]
    );
  }

  await db.query(
    "UPDATE applications SET notes = $1 WHERE account_id = $2 AND id = 'demo:figma'",
    [
      "Review my UIUC CS portfolio and prepare questions about the new-grad program.",
      user.id,
    ]
  );

  for (const [eventId, appId, kind, title, when] of [
    ["notion-screen", "notion", "Interview", "Recruiter screen", chicagoTime("2026-11-11T10:00")],
    ["stripe-oa", "stripe", "Deadline", "OA due", chicagoTime("2026-11-18T18:00")],
    ["linear-deadline", "linear", "Deadline", "Application due", { date: "2026-11-25" }],
  ]) {
    const details = { id: eventId, title, kind, when, url: null };
    await db.query(
      "INSERT INTO events (account_id, id, app_id, details) VALUES ($1, $2, $3, $4::jsonb)",
      [user.id, eventId, `demo:${appId}`, JSON.stringify(details)]
    );
  }

  const demoSuggestions = [
    [
      "figma",
      17,
      "Technical interview invitation",
      "Join our technical interview on November 19 at 2:00 PM Central Time.",
      "Interviewing",
      {
        action: "create",
        replacesEventId: null,
        title: "Technical interview",
        kind: "Interview",
        when: chicagoTime("2026-11-19T14:00"),
        url: "https://example.com/demo/figma-interview",
      },
    ],
    [
      "notion",
      16,
      "Final interview invitation",
      "We would like to invite you to a final interview. Scheduling details will follow.",
      "Interviewing",
      {
        action: "create",
        replacesEventId: null,
        title: "Final interview",
        kind: "Interview",
        when: null,
        url: null,
      },
    ],
    [
      "stripe",
      15,
      "Assessment deadline extended",
      "Your coding assessment is now due November 21 at 6:00 PM Central Time.",
      "Applied",
      {
        action: "replace",
        replacesEventId: "stripe-oa",
        title: "OA due",
        kind: "Deadline",
        when: chicagoTime("2026-11-21T18:00"),
        url: "https://example.com/demo/stripe-assessment",
      },
    ],
    [
      "linear",
      14,
      "Application received",
      "We received your Product Engineer, New Grad application. No action is needed.",
      "Applied",
      null,
    ],
  ];

  for (const [key, day, title, excerpt, stage, event] of demoSuggestions) {
    const record = parseBody(RecordSuggestionSchema, {
      source: { mailboxId: "demo-mailbox", messageId: `${key}-message` },
      appId: `demo:${key}`,
      title,
      from: `${key}-recruiting@example.com`,
      receivedAt: `2026-11-${day}T15:00:00Z`,
      excerpt,
      suggestedStage: stage,
      event,
    });
    await recordSuggestion(db, user.id, record);
  }
}