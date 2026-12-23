const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  FLAG_OVERRIDES_KEY,
  I18N_FLAG,
  LOCALE_KEY,
  NativeI18nStore,
  appStoragePath
} = require('../adapters/desktop/native-i18n');

function createFixture(t, initial = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-native-i18n-'));
  const storageFile = path.join(root, 'Antigravity', 'app_storage.json');
  const store = new NativeI18nStore({
    storageFile,
    stateFile: path.join(root, 'state.json'),
    backupDir: path.join(root, 'backups')
  });
  if (initial !== null) {
    fs.mkdirSync(path.dirname(storageFile), { recursive: true });
    fs.writeFileSync(storageFile, `${JSON.stringify(initial, null, 2)}\n`);
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, storageFile, store };
}

test('appStoragePath follows the host user-level storage location', () => {
  assert.equal(appStoragePath({ platform: 'darwin', home: '/Users/test' }), path.posix.join('/Users/test', 'Library', 'Application Support', 'Antigravity', 'app_storage.json'));
  assert.equal(appStoragePath({ platform: 'win32', home: 'C:/Users/test', env: {} }), path.win32.join('C:/Users/test', 'AppData', 'Roaming', 'Antigravity', 'app_storage.json'));
  assert.equal(appStoragePath({ platform: 'linux', home: '/home/test', env: {} }), path.posix.join('/home/test', '.config', 'Antigravity', 'app_storage.json'));
});

test('enable writes the official flags atomically and preserves unrelated settings', async t => {
  const initial = {
    theme: 'dark',
    [FLAG_OVERRIDES_KEY]: JSON.stringify({ 'other-flag': false }),
    [LOCALE_KEY]: 'en-US'
  };
  const { store, storageFile } = createFixture(t, initial);
  const result = await store.enable();
  assert.equal(result.ok, true);
  const saved = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
  assert.equal(saved.theme, 'dark');
  assert.deepEqual(JSON.parse(saved[FLAG_OVERRIDES_KEY]), { 'other-flag': false, [I18N_FLAG]: true });
  assert.equal(saved[LOCALE_KEY], 'zh-CN');
  assert.equal(fs.readdirSync(path.join(path.dirname(path.dirname(storageFile)), 'backups')).length, 1);
  assert.equal(store.statusSync().managed, true);
});

test('disable restores only values owned by Antigravity++', async t => {
  const { store, storageFile } = createFixture(t, { [FLAG_OVERRIDES_KEY]: JSON.stringify({ keep: true }), existing: 1 });
  await store.enable();
  const changed = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
  changed[LOCALE_KEY] = 'user-changed-locale';
  changed[FLAG_OVERRIDES_KEY] = JSON.stringify({ keep: false, [I18N_FLAG]: true });
  fs.writeFileSync(storageFile, `${JSON.stringify(changed)}\n`);
  await store.disable();
  const restored = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
  assert.equal(restored.existing, 1);
  assert.deepEqual(JSON.parse(restored[FLAG_OVERRIDES_KEY]), { keep: false });
  assert.equal(restored[LOCALE_KEY], 'user-changed-locale');
  assert.equal(store.statusSync().managed, false);
});

test('disable removes fields that were absent before enable', async t => {
  const { store, storageFile } = createFixture(t, {});
  await store.enable();
  await store.disable();
  assert.deepEqual(JSON.parse(fs.readFileSync(storageFile, 'utf8')), {});
});

test('community mode can safely disable a previous managed state and leaves manual settings alone', async t => {
  const { store, storageFile } = createFixture(t, { [FLAG_OVERRIDES_KEY]: JSON.stringify({ [I18N_FLAG]: false }), [LOCALE_KEY]: 'en-US' });
  await store.enable();
  await store.disable();
  const restored = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
  assert.deepEqual(JSON.parse(restored[FLAG_OVERRIDES_KEY]), { [I18N_FLAG]: false });
  assert.equal(restored[LOCALE_KEY], 'en-US');
  await store.disable();
  assert.equal(store.statusSync().managed, false);
});

test('corrupt host storage fails closed without changing bytes', async t => {
  const { store, storageFile } = createFixture(t, null);
  fs.mkdirSync(path.dirname(storageFile), { recursive: true });
  fs.writeFileSync(storageFile, '{broken');
  const before = fs.readFileSync(storageFile);
  await assert.rejects(store.enable(), error => error.code === 'storage-corrupt');
  assert.deepEqual(fs.readFileSync(storageFile), before);
});

test('malformed custom flags fail closed without changing bytes', async t => {
  const { store, storageFile } = createFixture(t, { [FLAG_OVERRIDES_KEY]: '{broken' });
  const before = fs.readFileSync(storageFile);
  await assert.rejects(store.enable(), error => error.code === 'overrides-corrupt');
  assert.deepEqual(fs.readFileSync(storageFile), before);
});

test('latest backup can restore the complete user-level file', async t => {
  const initial = { before: true, [LOCALE_KEY]: 'en-US' };
  const { store, storageFile } = createFixture(t, initial);
  await store.enable();
  fs.writeFileSync(storageFile, JSON.stringify({ after: true }));
  const result = await store.restoreBackup();
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(storageFile, 'utf8')), initial);
  assert.equal(store.statusSync().managed, false);
});

test('queued operations serialize concurrent enable and disable calls', async t => {
  const { store, storageFile } = createFixture(t, { keep: true });
  await Promise.all([store.enable(), store.disable(), store.enable()]);
  const saved = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
  assert.equal(saved.keep, true);
  assert.equal(saved[LOCALE_KEY], 'zh-CN');
  assert.equal(JSON.parse(saved[FLAG_OVERRIDES_KEY])[I18N_FLAG], true);
  assert.equal(store.statusSync().managed, true);
});
