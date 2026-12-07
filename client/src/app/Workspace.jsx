import React, { useEffect, useRef, useState } from 'react';
import Brand from '../components/ui/Brand.jsx';
import ThemeControl from '../features/theme/ThemeControl.jsx';
import DemoReset from '../features/auth/DemoReset.jsx';
import UserMenu from '../features/auth/UserMenu.jsx';
import { useAuth } from '../features/auth/AuthProvider.jsx';
import { pendingUpdates } from '@shared/workspace.js';
import { api } from '../lib/api.js';
import { calendarEvent, DEMO_TODAY } from '../lib/dates.js';
import Discover from '../features/jobs/Discover.jsx';
import ApplyDialog from '../features/jobs/ApplyDialog.jsx';
import Applications from '../features/applications/Applications.jsx';
import Calendar from '../features/calendar/Calendar.jsx';
import Updates from '../features/email-updates/Updates.jsx';
import GoogleConnection from '../features/email-updates/GoogleConnection.jsx';

const headings = {
  discover: 'Discover',
  applications: 'Applications',
  calendar: 'Calendar',
  updates: 'Email updates',
};

const listingRefreshTime = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});
const demoListingRefresh = '2026-11-17T14:30:00Z';

function prepareWorkspace(workspace, demo) {
  return {
    ...workspace,
    apps: workspace.apps.map(app => ({
      ...app,
      history: app.history.map(entry => ({
        ...entry,
        source: entry.source?.replace(/(^| · )Confirmed by you$/, '$1User confirmed'),
      })),
    })),
    events: workspace.events.map(calendarEvent),
    today: demo ? DEMO_TODAY : new Date().toLocaleDateString('sv-SE'),
  };
}

export default function Workspace() {
  const { user, error: authError } = useAuth();
  const [state, setState] = useState(null);
  const [connection] = useState(() => new URLSearchParams(window.location.search).get('connection'));
  const [view, setView] = useState(() => connection?.startsWith('gmail') ? 'updates'
    : connection?.startsWith('calendar') ? 'calendar' : 'applications');
  const [selected, setSelected] = useState(null);
  const [pendingApply, setPendingApply] = useState(null);
  const [demoResetCount, setDemoResetCount] = useState(0);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState(() => connection?.endsWith('-failed')
    ? 'Google did not grant access. Connect again and select the same Google account.' : '');
  const syncMode = state ? (state.syncMode ?? 'automatic') : null;
  const saving = useRef(false);
  const revision = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    api('/workspace', 'GET', undefined, controller.signal)
      .then(workspace => setState(prepareWorkspace(workspace, user.demo)))
      .catch(failure => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [user.id, user.demo]);

  useEffect(() => {
    if (user.demo || !syncMode || !['discover', 'updates', 'calendar'].includes(view)) return;
    const controller = new AbortController();
    const refresh = async () => {
      if (saving.current) return;
      const started = revision.current;
      try {
        if (syncMode === 'manual' && view === 'discover') {
          await api('/listings/refresh', 'POST', undefined, controller.signal);
        }
        const workspace = await api('/workspace', 'GET', undefined, controller.signal);
        if (started === revision.current && !saving.current && !controller.signal.aborted) {
          setState(prepareWorkspace(workspace, false));
        }
      } catch (failure) {
        if (syncMode === 'manual' && started === revision.current && !controller.signal.aborted) {
          setError(failure.message);
        }
      }
    };
    if (view === 'discover') refresh();
    if (syncMode === 'manual') return () => controller.abort();
    const timer = window.setInterval(refresh, view === 'discover' ? 60000 : 15000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [view, user.id, user.demo, syncMode]);

  useEffect(() => {
    if (!connection) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('connection');
    window.history.replaceState(null, '', url);
  }, [connection]);

  const navigate = next => { setView(next); setSelected(null); setNotice(''); setError(''); };
  const openDetails = id => { setView('applications'); setSelected(id); };
  const mutate = async (path, method, body, success) => {
    if (saving.current) return false;
    saving.current = true;
    revision.current += 1;
    setError('');
    setNotice('');
    try {
      await api(path, method, body);
      setState(prepareWorkspace(await api('/workspace'), user.demo));
      setNotice(success);
      return true;
    } catch (failure) {
      if (failure.status === 409) {
        const current = await api('/workspace').catch(() => null);
        if (current) setState(prepareWorkspace(current, user.demo));
      }
      setError(failure.message);
      return false;
    } finally {
      saving.current = false;
    }
  };

  const changeStage = (id, stage) => mutate('/applications/' + encodeURIComponent(id), 'PATCH', { stage }, 'Application stage saved.');
  const saveNotes = (id, notes) => mutate('/applications/' + encodeURIComponent(id), 'PATCH', { notes }, 'Preparation notes saved.');
  const removeApplication = async id => {
    if (await mutate('/applications/' + encodeURIComponent(id), 'DELETE', undefined, 'Application removed.')) {
      setSelected(current => current === id ? null : current);
    }
  };
  const track = (job, stage) => mutate('/tracker/listings/' + encodeURIComponent(job.id), 'PUT', { stage }, job.company + ' saved to Applications.');
  const skip = (job, skipped) => mutate('/skips/' + encodeURIComponent(job.id), 'PUT', { skipped }, job.company + (skipped ? ' moved to Skipped.' : ' restored.'));
  const decide = (id, decision) => mutate('/email-updates/' + encodeURIComponent(id) + '/decision', 'POST', decision,
    decision.status === 'accepted' ? 'Update confirmed.' : 'Suggestion ignored.');
  const syncInbox = () => mutate('/integrations/gmail/sync', 'POST');
  const resetDemo = async () => {
    if (await mutate('/demo/reset', 'POST', undefined, 'Demo reset.')) {
      setView('applications');
      setSelected(null);
      setPendingApply(null);
      setDemoResetCount(count => count + 1);
    }
  };
  const refreshedAt = user.demo ? demoListingRefresh : state?.listingsRefreshedAt;

  return <div id="cs409-job-ui" aria-label="Job Application Helper">
    <header className="jh-top"><Brand /><nav className="jh-nav" aria-label="Main navigation">{Object.entries(headings).map(([key, label]) => <button key={key} aria-current={view === key ? 'page' : undefined} onClick={() => navigate(key)}>{key === 'updates' ? 'Updates' : label}{key === 'updates' && state && <> <span id="jh-update-count">{pendingUpdates(state).length}</span></>}</button>)}</nav><div className="jh-header-controls">
      <div className="jh-header-actions"><ThemeControl />{user.demo && <DemoReset disabled={!state} onReset={resetDemo} />}</div>
      <UserMenu />
    </div></header>
    <main key={demoResetCount} className="jh-workspace">
      <div className="jh-pagehead">
        <h1>{headings[view]}</h1>
        {view === 'applications' && state && <button className="jh-btn jh-btn-main" onClick={() => navigate('discover')}>+ Find a job</button>}
        {view === 'discover' && state && <div className="jh-listing-refresh">
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
          </svg>
          <span>{user.demo ? 'Demo · ' : 'Daily · '}{refreshedAt
            ? <>Last refreshed <time dateTime={refreshedAt}>{listingRefreshTime.format(new Date(refreshedAt))}</time></>
            : 'Awaiting first refresh'}</span>
        </div>}
      </div>
      {notice && <div id="jh-notice" role="status">{notice}</div>}
      {(error || authError) && <div id="jh-workspace-error" className="jh-auth-error" role="alert">{error || authError}</div>}
      {!state && !error && <p role="status">Loading your workspace…</p>}
      {state && <>
        <div hidden={view !== 'discover'}><Discover apps={state.apps} jobs={state.jobs} preferences={state.preferences} demo={user.demo} skippedJobIds={state.skippedJobIds}
          onSavePreferences={preferences => mutate('/preferences', 'PUT', preferences, 'Discover preferences saved.')}
          onSkip={skip} onSave={job => track(job, 'Saved')} onApply={(_event, job) => setPendingApply(job)} /></div>
        <div hidden={view !== 'applications'}><Applications state={state} selected={view === 'applications' ? selected : null}
          onSelect={setSelected} onView={navigate} onStage={changeStage} onNotes={saveNotes} onRemove={removeApplication} /></div>
        {!user.demo && ['updates', 'calendar'].includes(view) && <GoogleConnection key={view}
          service={view === 'updates' ? 'gmail' : 'calendar'} syncMode={syncMode} onSyncInbox={syncInbox} />}
        {view === 'calendar' && <Calendar state={state} selected={selected} onSelect={setSelected}
          onStage={changeStage} onNotes={saveNotes} onRemove={removeApplication} />}
        {view === 'updates' && <Updates state={state} demo={user.demo} onDecision={decide} onView={navigate} onDetails={openDetails} />}
      </>}
    </main>
    {pendingApply && <ApplyDialog job={pendingApply} onDismiss={() => setPendingApply(null)} onConfirm={async () => {
      if (await track(pendingApply, 'Applied')) setPendingApply(null);
    }} />}
  </div>;
}
