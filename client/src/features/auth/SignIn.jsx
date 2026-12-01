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
      <section className="jh-auth-intro" aria-labelledby="welcome-title">
        <h1 id="welcome-title">Your next move<br />starts <span>here.</span></h1>
        <p className="jh-auth-description">Find roles, track applications, and prepare for interviews.</p>
      </section>
      <section className="jh-auth-card" aria-labelledby="sign-in-title">
        <h2 id="sign-in-title">Open your workspace</h2>
        {error && <div role="alert" className="jh-auth-error">{error}</div>}
        {googleEnabled && <a className="jh-btn jh-btn-main jh-sign-in-button" href="/api/auth/google">Sign in with Google</a>}
        <button type="button" className={'jh-btn jh-sign-in-button' + (googleEnabled ? '' : ' jh-btn-main')} disabled={busy} onClick={openDemo}>{busy ? 'Opening demo…' : 'Open demo'}</button>
        <p className="jh-auth-footnote">Demo jobs and recruiting emails are synthetic.</p>
      </section>
    </main>
  </div>;
}
