import React, { createContext, useContext, useEffect, useState } from 'react';
import { api } from '../../lib/api.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [status, setStatus] = useState('checking');
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const signIn = new URLSearchParams(window.location.search).get('signIn');
    if (signIn === 'failed' || signIn === 'denied') {
      setError(signIn === 'denied'
        ? 'This Google account is not enrolled in the pilot. Use Open demo instead.'
        : 'Google sign-in did not complete. Please try again.');
      window.history.replaceState(null, '', window.location.pathname);
    }
    api('/session', 'GET', undefined, controller.signal).then(session => {
      setUser(session.user);
      setGoogleEnabled(session.googleEnabled);
      setStatus(session.user ? 'signedIn' : 'signedOut');
    }).catch(failure => {
      if (!controller.signal.aborted) {
        setError(failure.message);
        setStatus('signedOut');
      }
    });
    return () => controller.abort();
  }, []);

  const openDemo = async () => {
    setStatus('signingIn');
    setError('');
    try {
      const session = await api('/auth/demo', 'POST');
      setUser(session.user);
      setStatus('signedIn');
    } catch (failure) {
      setError(failure.message);
      setStatus('signedOut');
    }
  };

  const signOut = async () => {
    try {
      await api('/auth/sign-out', 'POST');
      setUser(null);
      setError('');
      setStatus('signedOut');
    } catch (failure) {
      setError(failure.message);
    }
  };

  return <AuthContext.Provider value={{ user, status, error, googleEnabled, openDemo, signOut }}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth requires AuthProvider');
  return value;
}
