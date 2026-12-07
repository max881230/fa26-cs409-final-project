import React, { useState } from 'react';
import { STAGES } from '@shared/workspace.js';
import { nextEvent, eventTime } from '../../lib/dates.js';
import EventLink from '../../components/ui/EventLink.jsx';

export default function Details({ app, events, today, onClose, onStage, onNotes }) {
  const [stage, setStage] = useState(app.stage);
  const [notes, setNotes] = useState(app.notes);
  const next = nextEvent(events, app.id, today);
  const hasPostingLink = typeof app.applyUrl === 'string' && /^https?:\/\//i.test(app.applyUrl);
  return <aside id="jh-detail" aria-label="Application details">
    <div className="jh-detail-top"><h2>{app.company}</h2><button className="jh-close" aria-label="Close application details" onClick={onClose}>×</button></div>
    <p className="jh-detail-role">{app.role}</p>
    {(app.location || app.workArrangement || hasPostingLink) && <div className="jh-detail-posting">
      {(app.location || app.workArrangement) && <dl>
        {app.location && <><dt>Location</dt><dd>{app.location}</dd></>}
        {app.workArrangement && <><dt>Work arrangement</dt><dd>{app.workArrangement}</dd></>}
      </dl>}
      {hasPostingLink && <a className="jh-link" href={app.applyUrl} target="_blank" rel="noopener noreferrer">
        View job posting <span aria-hidden="true">↗</span>
      </a>}
    </div>}
    <div className="jh-status-edit"><label className="jh-field">Stage<select value={stage} onChange={e => setStage(e.target.value)}>{STAGES.map(value => <option key={value}>{value}</option>)}</select></label><button className="jh-btn jh-btn-main" onClick={() => onStage(app.id, stage)}>Save stage</button></div>
    <section className="jh-detail-section"><h3>Next step</h3>{next ? <div className="jh-nextbox"><strong>{next.title}</strong><small>{eventTime(next)}</small><EventLink event={next} /></div> : <p className="jh-muted">No upcoming event.</p>}</section>
    <section className="jh-detail-section"><h3>Activity</h3><ol className="jh-timeline">{app.history.map((item, index) => <li key={index}>{item.label}<small>{item.source}</small></li>)}</ol></section>
    <section className="jh-detail-section"><label className="jh-field" htmlFor="preparation-notes"><strong>Notes & preparation</strong></label><textarea className="jh-notes" id="preparation-notes" value={notes} onChange={e => setNotes(e.target.value)} /><div className="jh-note-actions"><button className="jh-btn jh-btn-main" onClick={() => onNotes(app.id, notes)}>Save notes</button></div></section>
  </aside>;
}
