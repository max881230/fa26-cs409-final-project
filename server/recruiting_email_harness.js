/** Inspect the shared recruiting inbox using local, deterministic adapters. */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  recordMessage,
  STAGES,
  validateWhen,
} from "./recruiting_email.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const FIXTURES = path.resolve(__dirname, "..", "tests", "fixtures");
export const INBOX = JSON.parse(
  fs.readFileSync(path.join(FIXTURES, "email-update-cases.json"), "utf8")
);
export const MODEL = JSON.parse(
  fs.readFileSync(path.join(FIXTURES, "recruiting-email-model.json"), "utf8")
);

export function fixtureModel(message) {
  return structuredClone(MODEL[message.subject]);
}

export class MemoryOperations {
  constructor(applications) {
    this.applications = new Map(
      applications.map((app) => [app.id, structuredClone(app)])
    );
    this.suggestions = new Map();
    this.decisions = new Map();
    this.history = [];
  }

  listApplications() {
    return {
      applications: structuredClone([...this.applications.values()]),
    };
  }

  recordSuggestion(suggestion) {
    const { mailboxId, messageId } = suggestion.source;
    const key = `gmail:${mailboxId}:${messageId}`;
    if (!this.suggestions.has(key)) {
      this.suggestions.set(key, structuredClone(suggestion));
    }
    return {
      id: key,
      status: this.decisions.get(key)?.status ?? "pending",
    };
  }

  decide(key, decision) {
    if (this.decisions.has(key)) {
      return structuredClone(this.decisions.get(key));
    }
    const suggestion = this.suggestions.get(key);
    let appId = suggestion.appId;
    const result = {
      id: key,
      status: decision.status,
      appId,
      confirmedStage: null,
      event: null,
    };

    const decisionKeys = Object.keys(decision);
    if (decisionKeys.length === 1 && decision.status === "ignored") {
      this.decisions.set(key, result);
      return structuredClone(result);
    }

    const stage = decision.stage;
    if (decision.status !== "accepted" || !STAGES.includes(stage)) {
      throw new Error("Expected an accept or ignore decision");
    }

    const proposal = suggestion.event;
    const allowed = new Set(["status", "stage", "appId", "createApplication"]);
    if (proposal) {
      allowed.add("when");
      if (proposal.action === "replace") {
        allowed.add("replacesEventId");
      }
    }
    if (decisionKeys.some((k) => !allowed.has(k))) {
      throw new Error("Decision cannot change those fields");
    }

    let app;
    if (decision.createApplication) {
      if (!("newApplication" in suggestion) || "appId" in decision) {
        throw new Error(
          "Choose a proposed new application or an existing application"
        );
      }
      const proposed = suggestion.newApplication;
      for (const existing of this.applications.values()) {
        if (
          existing.company.trim().toLowerCase() ===
            proposed.company.trim().toLowerCase() &&
          existing.role.trim().toLowerCase() ===
            proposed.role.trim().toLowerCase()
        ) {
          throw new Error(
            "This role is already tracked. Select an existing application."
          );
        }
      }
      appId = `app:${key}`;
      app = { id: appId, ...proposed, events: [] };
    } else {
      appId = decision.appId || appId;
      if (!this.applications.has(appId)) {
        throw new Error("Choose an application from the workspace");
      }
      app = structuredClone(this.applications.get(appId));
    }

    if (proposal) {
      const when = validateWhen(
        "when" in decision ? decision.when : proposal.when,
        proposal.kind
      );
      let target = null;
      if (proposal.action === "replace") {
        const targetId = decision.replacesEventId || proposal.replacesEventId;
        target = app.events.find((e) => e.id === targetId) || null;
        if (!target || target.kind !== proposal.kind) {
          throw new Error("Choose an original event of the same kind");
        }
      }
      const event = {
        id: target ? target.id : `event:${key}`,
        title: proposal.title,
        kind: proposal.kind,
        when: structuredClone(when),
        url: target && proposal.url === null ? target.url : proposal.url,
      };
      app.events = [...app.events.filter((item) => item.id !== event.id), event];
      result.event = event;
    }

    app.stage = stage;
    result.appId = appId;
    result.confirmedStage = stage;
    this.applications.set(appId, app);
    this.history.push({ suggestionId: key, appId, stage });
    this.decisions.set(key, result);
    return structuredClone(result);
  }
}

export async function runFixtureInbox() {
  const operations = new MemoryOperations(INBOX.applications);
  const messages = new Map();
  const outcomes = [];

  for (const item of INBOX.cases) {
    const name = item.name;
    const message =
      "replayOf" in item ? messages.get(item.replayOf) : item.message;
    messages.set(name, message);

    const outcome = await recordMessage(
      INBOX.mailboxId,
      message,
      fixtureModel,
      operations
    );
    outcome.name = name;
    outcome.decided = operations.decide(outcome.recorded.id, item.decision);
    outcome.applicationChanges = operations.history.length;
    outcomes.push(outcome);
  }
  return [outcomes, operations];
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isEntrypoint) {
  const [outcomes, operations] = await runFixtureInbox();
  console.log(
    JSON.stringify({ cases: outcomes, ...operations.listApplications() }, null, 2)
  );
}