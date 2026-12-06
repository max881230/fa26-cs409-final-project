import React, { useId } from 'react';
import { useTheme } from './ThemeProvider.jsx';

export default function ThemeControl() {
  const { preference, saved, changeTheme } = useTheme();
  const id = useId();
  const dark = preference === 'dark';
  const label = dark ? 'Switch to light theme' : 'Switch to dark theme';

  return <div className="jh-theme-control">
    <button type="button" className="jh-header-icon" aria-label={label} title={label} aria-describedby={!saved ? id : undefined}
      onClick={() => changeTheme(dark ? 'light' : 'dark')}>
      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {dark ? <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
        </> : <path d="M21 13.3A9 9 0 0 1 10.7 3 9 9 0 1 0 21 13.3Z" />}
      </svg>
    </button>
    {!saved && <span id={id} className="jh-small" role="status">For this visit only</span>}
  </div>;
}
