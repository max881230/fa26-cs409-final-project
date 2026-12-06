import React from 'react';
import { useAuth } from './AuthProvider.jsx';

export default function UserMenu() {
  const { user, signOut } = useAuth();
  return <div className="jh-user-menu">
    {user.demo
      ? <img className="jh-avatar jh-avatar-photo" src="/demo-avatar.jpg" alt="" width="32" height="32" />
      : <span className="jh-avatar" aria-hidden="true">{user.name[0]}</span>}
    <span className="jh-user-name">{user.name}</span>
    <button type="button" className="jh-header-icon jh-sign-out" aria-label="Sign out" title="Sign out" onClick={signOut}>
      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M10 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h5M10 12h10m-4-4 4 4-4 4" />
      </svg>
    </button>
  </div>;
}
