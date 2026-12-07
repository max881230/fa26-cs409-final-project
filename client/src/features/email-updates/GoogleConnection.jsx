import React, { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';

const syncTime = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});

export default function GoogleConnection({ service, syncMode, onSyncInbox }) {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const isGmail = service === 'gmail';
  const title = isGmail ? 'Gmail' : 'Google Calendar';
  const connected = status?.[service + 'Connected'];
  const enabled = status?.googleEnabled && (!isGmail || status.modelEnabled);
  const provider = status?.modelProvider === 'lumen' ? 'NCSA Lumen' : 'OpenAI';
  const manual = syncMode === 'manual';

  useEffect(() => {
    const controller = new AbortController();
    const poll = async () => {
      try {
        const value = await api('/integrations', 'GET', undefined, controller.signal);
        if (!controller.signal.aborted) setStatus(value);
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure.message);
      }
    };
    poll();
    if (manual) return () => controller.abort();
    const timer = window.setInterval(poll, 15000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [manual]);

  const update = async action => {
    setBusy(true);
    setError('');
    try {
      await action();
      setStatus(await api('/integrations'));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  };

  return <section className="jh-google-connection" aria-label={title + ' connection'}>
    <div>
      <strong>{title}</strong>
      {(!isGmail || status) && <p className="jh-small jh-muted">{isGmail
        ? `Recruiting email text is sent to ${provider} for extraction.`
        : 'Exports confirmed events to your primary calendar.'}</p>}
      {status && !enabled && <p className="jh-small jh-muted">This connection is unavailable.</p>}
      {isGmail && connected && manual && <p className="jh-small">
        {status.gmailLastSyncedAt
          ? <>Last synced <time dateTime={status.gmailLastSyncedAt}>{syncTime.format(new Date(status.gmailLastSyncedAt))}</time></>
          : 'No successful sync yet.'}
        {status.gmailPending > 0 && <> · {status.gmailPending} queued for the next sync</>}
      </p>}
      {!isGmail && status?.calendarPending > 0 && <p className="jh-small">{status.calendarPending} waiting to sync</p>}
      {(error || status?.[service + 'Error']) && <p className="jh-auth-error" role="alert">{error || status[service + 'Error']}</p>}
    </div>
    <div className="jh-google-controls">
      {connected ? <>
        {isGmail && manual && <button type="button" className="jh-btn jh-btn-main" disabled={busy || !enabled}
          onClick={() => update(onSyncInbox)}>{busy ? 'Syncing…' : 'Sync inbox'}</button>}
        {isGmail && <label className="jh-small"><input type="checkbox" checked={status.autoConfirm} disabled={busy}
          onChange={event => update(() => api('/integrations/gmail', 'PUT', { autoConfirm: event.target.checked }))} /> Auto-confirm clear matches</label>}
        {!isGmail && status.calendarPending > 0 && <button type="button" className="jh-btn jh-btn-main" disabled={busy}
          onClick={() => update(() => api('/integrations/retry', 'POST'))}>Retry sync</button>}
        <button type="button" className="jh-btn jh-btn-quiet" disabled={busy}
          onClick={() => update(() => api('/integrations/' + service, 'DELETE'))}>Disconnect {title}</button>
      </> : enabled && <a href={'/api/auth/google/connect/' + service} className="jh-btn jh-btn-main">Connect {title}</a>}
    </div>
  </section>;
}
