import React from 'react';
import Brand from '../../components/ui/Brand.jsx';
import ThemeControl from '../theme/ThemeControl.jsx';
import { useAuth } from './AuthProvider.jsx';

export default function SignIn() {
  const { openDemo, googleEnabled, status, error } = useAuth();
  const busy = status === 'signingIn';

  return <div id="cs409-job-ui" className="jh-auth-shell">
    <header className="jh-top jh-auth-top"><Brand /><ThemeControl /></header>
    <main className="jh-auth-main">
      <section className="jh-auth-card" aria-labelledby="sign-in-title">
        <h1 id="sign-in-title">Open your workspace</h1>
        {error && <div role="alert" className="jh-auth-error">{error}</div>}
        {googleEnabled && <a className="jh-btn jh-btn-main jh-sign-in-button" href="/api/auth/google">Sign in with Google</a>}
        <button type="button" className={'jh-btn jh-sign-in-button' + (googleEnabled ? '' : ' jh-btn-main')} disabled={busy} onClick={openDemo}>{busy ? 'Opening demo…' : 'Open demo'}</button>
      </section>
    </main>
  </div>;
}
