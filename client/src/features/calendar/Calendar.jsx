import React, { useState } from 'react';
import { sortedEvents, eventClock, eventTime } from '../../lib/dates.js';
import Details from '../applications/Details.jsx';
import EventLink from '../../components/ui/EventLink.jsx';

const monthLabel = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export default function Calendar({ state, selected, onSelect, onStage, onNotes, onRemove }) {
  const [month, setMonth] = useState(() => new Date(state.today.slice(0, 7) + '-01T00:00:00Z'));
  const year = month.getUTCFullYear();
  const index = month.getUTCMonth();
  const start = 1 - (month.getUTCDay() + 6) % 7;
  const appFor = id => state.apps.find(app => app.id === id);
  const app = appFor(selected);
  const days = Array.from({ length: 42 }, (_, day) => {
    const date = new Date(Date.UTC(year, index, start + day));
    const iso = date.toISOString().slice(0, 10);
    return <div key={iso} className={'jh-day' + (date.getUTCMonth() !== index ? ' is-outside' : '') + (iso === state.today ? ' is-demo-today' : '')}>
      <span>{date.getUTCDate()}</span>
      {state.events.filter(event => event.date === iso).map(event => <button key={event.id} className="jh-event" data-kind={event.kind}
        onClick={() => onSelect(event.app)} aria-label={appFor(event.app)?.company + ' ' + event.title + ' ' + eventTime(event)}>
        {appFor(event.app)?.company}<br />{event.title}{event.time && <small className="jh-event-time">{eventClock(event)}</small>}
      </button>)}
    </div>;
  });
  return <div className={'jh-layout' + (app ? ' jh-has-detail' : '')}>
    <section id="jh-content" aria-label="Recruiting calendar"><div className="jh-calendar-layout">
      <div className="jh-calendar">
        <div className="jh-cal-head">
          <button type="button" className="jh-btn jh-btn-quiet" aria-label="Previous month" onClick={() => setMonth(new Date(Date.UTC(year, index - 1, 1)))}>‹</button>
          <h2>{monthLabel.format(month)}</h2>
          <button type="button" className="jh-btn jh-btn-quiet" aria-label="Next month" onClick={() => setMonth(new Date(Date.UTC(year, index + 1, 1)))}>›</button>
        </div>
        <div className="jh-weekdays">{['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(day => <span key={day}>{day}</span>)}</div>
        <div className="jh-month">{days}</div>
      </div>
      <div className="jh-agenda"><h3>Schedule</h3>{sortedEvents(state.events).map(event => <article key={event.id} className="jh-agenda-entry">
        <div><strong>{appFor(event.app)?.company} · {event.title}</strong><small>{eventTime(event)}</small><EventLink event={event} /></div>
        <button className="jh-btn jh-btn-quiet" onClick={() => onSelect(event.app)} aria-label={'Open ' + appFor(event.app)?.company + ' ' + event.title}>View</button>
      </article>)}</div>
    </div></section>
    {app && <Details key={app.id + ':' + app.stage} app={app} events={state.events} today={state.today}
      onClose={() => onSelect(null)} onStage={onStage} onNotes={onNotes} onRemove={onRemove} />}
  </div>;
}
