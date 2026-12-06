import React from 'react';
import { useAuth } from './AuthProvider.jsx';

export default function UserMenu() {
  const { user, signOut } = useAuth();
  return <div className="jh-user-menu">
    {user.demo
      ? <img className="jh-avatar jh-avatar-photo" src="/demo-avatar.jpg" alt="" width="32" height="32" />
      : <span className="jh-avatar" aria-hidden="true">{user.name[0]}</span>}
    <span className="jh-user-name">{user.name}</span>
    <button className="jh-btn jh-btn-quiet" onClick={signOut}>Sign out</button>
  </div>;
}
