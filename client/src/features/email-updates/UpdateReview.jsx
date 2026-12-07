import React, { useState } from 'react';
import { STAGES } from '@shared/workspace.js';
import { eventTime, timedSchedule } from '../../lib/dates.js';
import { api } from '../../lib/api.js';
import EventLink from '../../components/ui/EventLink.jsx';

export default function UpdateReview({ update, apps, events, onDecision, onView, onDetails, onNext, hasNext, showSource }) {
  const matched = apps.find(app => app.id === update.appId);
  const pending = update.status === 'pending';
  const proposal = update.event;
  const schedule = proposal?.when;
  const originalDate = schedule?.date || schedule?.startsAt?.slice(0, 16) || '';
  const originalZone = schedule?.timeZone || 'America/Chicago';
  const [selection, setChoice] = useState(matched?.id || (update.newApplication ? 'new' : ''));
  const [companyName, setCompanyName] = useState(update.newApplication?.company || '');
  const [jobTitle, setJobTitle] = useState(update.newApplication?.role || '');
  const [stage, setStage] = useState(update.suggestedStage || matched?.stage || '');
  const [replaceId, setReplaceId] = useState(proposal?.replacesEventId || '');
  const [dateOnly, setDateOnly] = useState(Boolean(schedule?.date || (!schedule && proposal?.kind === 'Deadline')));
  const [date, setDate] = useState(originalDate);
  const [zone, setZone] = useState(originalZone);
  const [error, setError] = useState('');
  const [source, setSource] = useState(null);
  const [sourceError, setSourceError] = useState('');
  const showMessage = event => {
    if (!event.currentTarget.open || source) return;
    setSourceError('');
    api('/email-updates/' + encodeURIComponent(update.id) + '/source')
      .then(setSource).catch(failure => setSourceError(failure.message));
  };
  const choice = selection === 'manual' || selection === 'new' || apps.some(app => app.id === selection) ? selection : '';
  const replacementOptions = events.filter(event => event.app === choice && event.kind === proposal?.kind);
  const originalEvent = events.find(event => event.id === proposal?.replacesEventId);
  const eligible = new Set(update.candidateAppIds || []);
  const choices = [...apps.filter(app => eligible.has(app.id)), ...apps.filter(app => !eligible.has(app.id))];
  const company = matched?.company || update.newApplication?.company;
  const addingApplication = choice === 'manual';

  const selectApplication = id => {
    setChoice(id);
    setReplaceId(id === update.appId ? proposal?.replacesEventId || '' : '');
    if (!update.suggestedStage) setStage(apps.find(app => app.id === id)?.stage || '');
  };

  const confirm = event => {
    event.preventDefault();
    setError('');
    const decision = { status: 'accepted', stage };
    if (addingApplication) {
      const manualApplication = { company: companyName.trim(), role: jobTitle.trim() };
      if (!manualApplication.company || !manualApplication.role) {
        setError('Enter the company and job title.');
        return;
      }
      decision.manualApplication = manualApplication;
    } else if (choice === 'new') decision.createApplication = true;
    else if (choice !== update.appId) decision.appId = choice;
    if (proposal?.action === 'replace' && replaceId !== proposal.replacesEventId) decision.replacesEventId = replaceId;
    if (proposal && (!schedule || date !== originalDate || (!dateOnly && zone.trim() !== originalZone))) {
      try {
        decision.when = dateOnly ? { date } : timedSchedule(date, zone.trim());
      } catch (failure) {
        setError(failure instanceof RangeError ? 'Enter a valid date, time, and IANA time zone.' : failure.message);
        return;
      }
    }
    onDecision(update.id, decision);
  };

  return <article className="jh-review" aria-labelledby="update-title">
    <div className="jh-companyline"><span className="jh-badge" data-stage={pending ? 'Applied' : update.status === 'accepted' ? 'Offered' : undefined}>
      {pending ? 'Needs review' : update.status === 'accepted' ? 'Confirmed' : 'Ignored'}
    </span><span className="jh-small jh-muted">{update.received}</span></div>
    <h2 id="update-title">{company && company + ' · '}{update.title}</h2>
    {!pending && (matched || update.newApplication) && <p className="jh-small jh-muted">{matched?.role || update.newApplication.role}</p>}
    <div className="jh-email"><div className="jh-small"><strong>From</strong> {update.from}</div><blockquote>{update.excerpt}</blockquote>
      {showSource && <details onToggle={showMessage}>
        <summary>Source message</summary>
        {source ? <><strong>{source.subject}</strong><div className="jh-source-text">{source.body}</div></>
          : <p className="jh-small" role="status">{sourceError || 'Loading source message…'}</p>}
      </details>}
      {proposal && <EventLink event={{ ...proposal, url: proposal.url ?? originalEvent?.url }} />}
    </div>
    {pending ? <form onSubmit={confirm}>
      {error && <p className="jh-auth-error" role="alert">{error}</p>}
      <div className="jh-review-fields">
        <label className="jh-field">Application<select value={choice} required onChange={event => selectApplication(event.target.value)}>
          <option value="">Choose an application</option>
          {update.newApplication && <option value="new">Create {update.newApplication.company} · {update.newApplication.role}</option>}
          {proposal?.action !== 'replace' && <option value="manual">Add new application</option>}
          {choices.map(app => <option key={app.id} value={app.id}>{app.company} · {app.role}</option>)}
        </select></label>
        <label className="jh-field">Confirm stage<select value={stage} required onChange={event => setStage(event.target.value)}>
          <option value="">Choose a stage</option>{STAGES.map(value => <option key={value}>{value}</option>)}
        </select></label>
        {addingApplication && <>
          <label className="jh-field">Company<input required maxLength={300} value={companyName} onChange={event => setCompanyName(event.target.value)} /></label>
          <label className="jh-field">Job title<input required maxLength={300} value={jobTitle} onChange={event => setJobTitle(event.target.value)} /></label>
        </>}
        {proposal?.action === 'replace' && <label className="jh-field">Original event<select required value={replaceId} onChange={event => setReplaceId(event.target.value)}>
          <option value="">Choose the original event</option>
          {replacementOptions.map(event => <option key={event.id} value={event.id}>{event.title} · {eventTime(event)}</option>)}
        </select></label>}
        {proposal && <>
          <label className="jh-field">{dateOnly ? 'Deadline date' : 'Date and time'}<input type={dateOnly ? 'date' : 'datetime-local'} required value={date} onChange={event => setDate(event.target.value)} /></label>
          {!dateOnly && <label className="jh-field">Time zone<input required value={zone} placeholder="America/Chicago" onChange={event => setZone(event.target.value)} /></label>}
          {proposal.kind === 'Deadline' && <label><input type="checkbox" checked={dateOnly} onChange={event => {
            setDateOnly(event.target.checked);
            setDate(event.target.checked ? date.slice(0, 10) : '');
          }} /> Date only</label>}
        </>}
      </div>
      <div className="jh-review-actions">
        <button type="submit" className="jh-btn jh-btn-main">Confirm update</button>
        <button type="button" className="jh-btn jh-btn-quiet" onClick={() => onDecision(update.id, { status: 'ignored' })}>Ignore</button>
        {matched && <button type="button" className="jh-link" onClick={() => onDetails(matched.id)}>View application</button>}
      </div>
    </form> : <>
      {update.status === 'accepted' && <p className="jh-update-result">Confirmed as {update.confirmedStage}</p>}
      <div className="jh-review-actions">
        {hasNext && <button className="jh-btn jh-btn-main" onClick={onNext}>Next pending update</button>}
        {matched && <button className="jh-btn" onClick={() => onDetails(matched.id)}>View application</button>}
        {proposal && update.status === 'accepted' && <button className="jh-btn jh-btn-quiet" onClick={() => onView('calendar')}>Open calendar</button>}
      </div>
    </>}
  </article>;
}
