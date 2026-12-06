import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { THEME_KEY, readTheme, saveTheme } from '../client/src/lib/theme.js';
import { memoryStorage, blockedStorage } from './helpers/memory-storage.js';

test('explicit light and dark preferences persist across reads', () => {
  const storage = memoryStorage();
  assert.equal(saveTheme('dark', storage), true);
  assert.equal(readTheme(storage), 'dark');
  assert.equal(saveTheme('light', storage), true);
  assert.equal(readTheme(storage), 'light');
});

test('missing, legacy system, invalid, and blocked storage default to light', () => {
  const storage = memoryStorage();
  assert.equal(readTheme(storage), 'light');
  for (const value of ['system', 'invalid']) {
    storage.setItem(THEME_KEY, value);
    assert.equal(readTheme(storage), 'light');
  }
  assert.equal(readTheme(blockedStorage), 'light');
  assert.equal(saveTheme('dark', blockedStorage), false);
});

test('the pre-paint initializer agrees with the React preference', () => {
  const source = readFileSync(new URL('../client/public/theme-init.js', import.meta.url), 'utf8');
  const stores = ['light', 'dark', 'system', 'invalid'].map(value => memoryStorage({ [THEME_KEY]: value }));
  for (const storage of [...stores, memoryStorage(), blockedStorage]) {
    const root = { dataset: {} };
    runInNewContext(source, { document: { documentElement: root }, localStorage: storage });
    assert.equal(root.dataset.theme, readTheme(storage));
  }
});
