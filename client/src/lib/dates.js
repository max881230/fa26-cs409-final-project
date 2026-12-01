export const DEMO_TODAY = '2026-11-17';
export const sortedEvents = events => [...events].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
export const dateLabel = date => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
export const eventClock = event => event.time && `${event.time} ${event.timeZone && event.timeZone !== 'America/Chicago' ? event.timeZone : 'CT'}`;
export const eventTime = event => event.time ? `${dateLabel(event.date)} · ${eventClock(event)}` : dateLabel(event.date);
export const nextEvent = (events, id, today = DEMO_TODAY) => sortedEvents(events).find(event => event.app === id && event.date >= today);

export function calendarEvent(event) {
  const { startsAt, date, timeZone } = event.when;
  return { ...event, date: date || startsAt.slice(0, 10), time: startsAt?.slice(11, 16) || '', timeZone };
}

export function timedSchedule(value, timeZone) {
  const clock = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' });
  const offsetAt = instant => clock.formatToParts(instant).find(part => part.type === 'timeZoneName').value.slice(3) || 'Z';
  const local = new Date(value + ':00Z').getTime();
  const day = 24 * 60 * 60 * 1000;
  const offsets = new Set([local - day, local, local + day].map(offsetAt));
  const matches = [...offsets].map(offset => ({
    offset, startsAt: value + ':00' + offset,
  })).filter(({ startsAt, offset }) => offsetAt(Date.parse(startsAt)) === offset);
  if (matches.length !== 1) throw new Error('Choose a time that occurs once in this time zone.');
  return { startsAt: matches[0].startsAt, timeZone };
}
