import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STAGES } from '../shared/workspace.js';

const fixtures = JSON.parse(readFileSync(new URL('./fixtures/email-update-cases.json', import.meta.url), 'utf8'));
const sourceId = /^[A-Za-z0-9_-]+$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(Z|[+-]\d{2}:[0-5]\d)$/;

function checkDate(date) {
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(new Date(date + 'T00:00:00Z').toISOString().slice(0, 10), date);
}

function checkEvent({ title, kind, when, url }) {
  assert.ok(typeof title === 'string' && title.trim());
  assert.ok(['Interview', 'Deadline'].includes(kind));
  if (url !== null) assert.ok(['http:', 'https:'].includes(new URL(url).protocol));

  if (Object.hasOwn(when, 'date')) {
    assert.deepEqual(Object.keys(when), ['date']);
    assert.equal(kind, 'Deadline');
    checkDate(when.date);
    return;
  }

  assert.deepEqual(Object.keys(when).sort(), ['startsAt', 'timeZone']);
  assert.ok(typeof when.timeZone === 'string' && when.timeZone);
  assert.match(when.startsAt, timestamp);
  checkDate(when.startsAt.slice(0, 10));
  const offset = when.startsAt.match(timestamp)[1];
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: when.timeZone, timeZoneName: 'longOffset' });
  const actualOffset = zone.formatToParts(new Date(when.startsAt)).find(part => part.type === 'timeZoneName').value;
  assert.equal(actualOffset, ['Z', '+00:00'].includes(offset) ? 'GMT' : 'GMT' + offset);
}

test('synthetic email fixtures follow the lookup, record, and decision contract', () => {
  assert.match(fixtures.mailboxId, sourceId);
  const apps = new Map();
  for (const app of fixtures.applications) {
    assert.ok(app.id && app.company && app.role && STAGES.includes(app.stage));
    assert.ok(!apps.has(app.id));
    for (const event of app.events) checkEvent(event);
    apps.set(app.id, structuredClone(app));
  }

  const messageIds = new Set();
  const completed = new Map();
  for (const { name, message, record, recorded, decision, decided, replayOf } of fixtures.cases) {
    assert.ok(!completed.has(name), name);
    if (replayOf) {
      const original = completed.get(replayOf);
      assert.ok(original, name);
      assert.deepEqual(recorded, { id: original.id, status: original.status }, name);
      assert.deepEqual(decided, original, name);
      continue;
    }

    assert.match(message.id, sourceId);
    assert.ok(!messageIds.has(message.id), name);
    messageIds.add(message.id);
    assert.ok(message.from && message.subject && message.body, name);
    assert.match(message.receivedAt, timestamp);
    assert.ok(message.receivedAt.endsWith('Z'));
    checkDate(message.receivedAt.slice(0, 10));
    const id = 'gmail:' + fixtures.mailboxId + ':' + message.id;
    assert.deepEqual(recorded, { id, status: 'pending' }, name);

    assert.ok(record.title && record.excerpt && message.body.includes(record.excerpt), name);
    assert.ok(record.suggestedStage === null || STAGES.includes(record.suggestedStage), name);
    assert.ok(record.event === null || (record.event && typeof record.event === 'object'), name);
    if (record.appId !== null) assert.ok(apps.has(record.appId), name);
    if (record.candidateAppIds) {
      assert.equal(record.appId, null, name);
      assert.equal(new Set(record.candidateAppIds).size, record.candidateAppIds.length, name);
      for (const candidate of record.candidateAppIds) assert.ok(apps.has(candidate), name);
    }
    if (record.newApplication) {
      assert.equal(record.appId, null, name);
      assert.equal(record.event, null, name);
      assert.ok(!record.candidateAppIds?.length && record.newApplication.company && record.newApplication.role, name);
    }

    if (record.event) {
      checkEvent(record.event);
      assert.ok(['create', 'replace'].includes(record.event.action), name);
      if (record.event.action === 'create') assert.equal(record.event.replacesEventId, null, name);
      if (record.event.replacesEventId !== null) {
        const target = apps.get(record.appId)?.events.find(event => event.id === record.event.replacesEventId);
        assert.equal(target?.kind, record.event.kind, name);
      }
    }

    if (decision.status === 'ignored') {
      assert.deepEqual(decision, { status: 'ignored' }, name);
      assert.deepEqual(decided, { id, status: 'ignored', appId: record.appId, confirmedStage: null, event: null }, name);
    } else {
      assert.equal(decision.status, 'accepted', name);
      assert.ok(STAGES.includes(decision.stage), name);
      if (record.appId !== null) assert.equal(decision.appId, undefined, name);
      let appId = record.appId ?? decision.appId;
      if (decision.createApplication) {
        assert.ok(record.newApplication && !appId, name);
        appId = 'app:' + id;
        assert.ok(!apps.has(appId), name);
        apps.set(appId, { ...record.newApplication, stage: decision.stage, events: [] });
      }
      const app = apps.get(appId);
      assert.ok(app, name);

      let event = null;
      if (record.event) {
        const { action, replacesEventId, title, kind, when, url } = record.event;
        const targetId = replacesEventId ?? decision.replacesEventId;
        if (action === 'create' || replacesEventId !== null) assert.equal(decision.replacesEventId, undefined, name);
        const target = app.events.find(event => event.id === targetId);
        if (action === 'replace') assert.equal(target?.kind, kind, name);
        event = { id: target?.id ?? 'event:' + id, title, kind, when: decision.when ?? when, url: url ?? target?.url ?? null };
        checkEvent(event);
        app.events = [...app.events.filter(item => item.id !== event.id), event];
      } else {
        assert.equal(decision.when, undefined, name);
        assert.equal(decision.replacesEventId, undefined, name);
      }
      assert.deepEqual(decided, { id, status: 'accepted', appId, confirmedStage: decision.stage, event }, name);
      app.stage = decision.stage;
    }
    completed.set(name, decided);
  }
});
