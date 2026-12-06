export const THEME_KEY = 'cs409-job-helper:theme:v1';

export function normalizeTheme(value) {
  return value === 'dark' ? 'dark' : 'light';
}

function browserLocalStorage() {
  try { return globalThis.localStorage; } catch { return undefined; }
}

export function readTheme(storage = browserLocalStorage()) {
  try { return normalizeTheme(storage?.getItem(THEME_KEY)); } catch { return 'light'; }
}

export function saveTheme(value, storage = browserLocalStorage()) {
  try { storage?.setItem(THEME_KEY, normalizeTheme(value)); return Boolean(storage); } catch { return false; }
}
