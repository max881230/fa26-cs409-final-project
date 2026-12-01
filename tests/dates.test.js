import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarEvent, eventTime, nextEvent, timedSchedule } from '../client/src/lib/dates.js';
import { acceptUpdate } from '../shared/workspace.js';
import { createInitialWorkspace } from '../client/src/mocks/fixtures.js';

test('next steps show the new interview rather than an earlier completed screen', () => {
  const initial = createInitialWorkspace();
  assert.equal(nextEvent(initial.events, 'notion'), undefined);
  const updated = acceptUpdate(initial, 'notion-final-interview', 'Interviewing', '2026-11-20T11:00');
  assert.equal(nextEvent(updated.events, 'notion').id, 'notion-final');
  assert.equal(updated.events.find(event => event.id === 'notion-screen').date, '2026-11-11');
});

test('date-only deadlines have no clock label and timed events retain their zone', () => {
  assert.equal(eventTime(calendarEvent({ when: { date: '2026-11-25' } })), 'Nov 25');
  const when = timedSchedule('2026-11-20T15:30', 'America/New_York');
  assert.deepEqual(when, { startsAt: '2026-11-20T15:30:00-05:00', timeZone: 'America/New_York' });
  assert.equal(eventTime(calendarEvent({ when })), 'Nov 20 · 15:30 America/New_York');
});

test('review requires an unambiguous local clock time when supplying a schedule', () => {
  assert.throws(() => timedSchedule('2026-03-08T02:30', 'America/Chicago'), /occurs once/);
  assert.throws(() => timedSchedule('2026-11-01T01:30', 'America/Chicago'), /occurs once/);
});
