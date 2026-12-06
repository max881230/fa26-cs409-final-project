import React, { createContext, useContext, useEffect, useState } from 'react';
import { THEME_KEY, normalizeTheme, readTheme, saveTheme } from '../../lib/theme.js';

const ThemeContext = createContext(null);

export function ThemeProvider({ children }) {
  const [preference, setPreference] = useState(readTheme);
  const [saved, setSaved] = useState(true);

  useEffect(() => {
    document.documentElement.dataset.theme = preference;
  }, [preference]);

  useEffect(() => {
    const onStorage = event => { if (event.key === THEME_KEY || event.key === null) { setPreference(readTheme()); setSaved(true); } };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const changeTheme = value => {
    const theme = normalizeTheme(value);
    setPreference(theme);
    setSaved(saveTheme(theme));
  };

  return <ThemeContext.Provider value={{ preference, saved, changeTheme }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const value = useContext(ThemeContext);
  if (!value) throw new Error('useTheme requires ThemeProvider');
  return value;
}
