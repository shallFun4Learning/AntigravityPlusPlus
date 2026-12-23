const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const FLAG_OVERRIDES_KEY = 'jetski.developer.customFlagOverrides';
const I18N_FLAG = 'enable-i18n';
const LOCALE_KEY = 'agy.locale';
const NATIVE_LOCALE = 'zh-CN';
const SCHEMA = 1;
const RENAME_REFUSED_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_DELAYS_MS = [50, 100, 150, 200];

function isRecord(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function fail(code, message) { const error = new Error(message || code); error.code = code; return error; }

function appStoragePath({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const base = platform === 'win32'
    ? (env.APPDATA || join(home, 'AppData', 'Roaming'))
    : platform === 'darwin'
      ? join(home, 'Library', 'Application Support')
      : platform === 'linux'
        ? (env.XDG_CONFIG_HOME || join(home, '.config'))
        : null;
  if (!base) throw new Error('仅支持 macOS、Windows 和 Linux');
  return join(base, 'Antigravity', 'app_storage.json');
}

function parseJson(raw, code, message) {
  try {
    const value = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    if (!isRecord(value)) throw new Error('not an object');
    return value;
  } catch { throw fail(code, message); }
}

function readStorageSync(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, raw: null, items: {} };
    throw fail('storage-unreadable', 'Antigravity 用户存储无法读取，已拒绝覆盖');
  }
  if (!raw.trim()) return { exists: true, raw, items: {} };
  return { exists: true, raw, items: parseJson(raw, 'storage-corrupt', 'Antigravity 用户存储不是有效 JSON，已拒绝覆盖') };
}

async function readStorage(file) {
  let raw;
  try { raw = await fsp.readFile(file, 'utf8'); }
  catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, raw: null, items: {} };
    throw fail('storage-unreadable', 'Antigravity 用户存储无法读取，已拒绝覆盖');
  }
  if (!raw.trim()) return { exists: true, raw, items: {} };
  return { exists: true, raw, items: parseJson(raw, 'storage-corrupt', 'Antigravity 用户存储不是有效 JSON，已拒绝覆盖') };
}

function parseOverrides(items) {
  if (!Object.hasOwn(items, FLAG_OVERRIDES_KEY)) return { overrides: {}, absent: true };
  const raw = items[FLAG_OVERRIDES_KEY];
  if (raw === null || (typeof raw === 'string' && !raw.trim())) return { overrides: {}, absent: false };
  if (typeof raw !== 'string') throw fail('overrides-corrupt', 'Antigravity 自定义开关格式异常，已拒绝覆盖');
  return { overrides: parseJson(raw, 'overrides-corrupt', 'Antigravity 自定义开关不是有效 JSON，已拒绝覆盖'), absent: false };
}

function serialize(items) { return `${JSON.stringify(items, null, 2)}\n`; }
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function writeAtomic(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    const handle = await fsp.open(temporary, 'wx', 0o600);
    try { await handle.writeFile(text, 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    let attempts = 0;
    for (;;) {
      try { await fsp.rename(temporary, file); return; }
      catch (error) {
        if (!RENAME_REFUSED_CODES.has(error?.code) || attempts >= RENAME_RETRY_DELAYS_MS.length) throw error;
        await sleep(RENAME_RETRY_DELAYS_MS[attempts++]);
      }
    }
  } finally { await fsp.rm(temporary, { force: true }); }
}

class NativeI18nStore {
  constructor({ storageFile, stateFile, backupDir } = {}) {
    if (!storageFile) throw new Error('Antigravity 用户存储路径不能为空');
    this.storageFile = storageFile;
    this.stateFile = stateFile || path.join(path.dirname(storageFile), 'native-i18n-state.json');
    this.backupDir = backupDir || path.join(path.dirname(storageFile), 'native-i18n-backups');
    this.queue = Promise.resolve();
  }

  run(operation) {
    const pending = this.queue.then(operation, operation);
    this.queue = pending.catch(() => {});
    return pending;
  }

  readStateSync() {
    try {
      const state = parseJson(fs.readFileSync(this.stateFile, 'utf8'), 'state-corrupt', '');
      return state.schema === SCHEMA ? state : null;
    } catch { return null; }
  }

  async readState() {
    try {
      const state = parseJson(await fsp.readFile(this.stateFile, 'utf8'), 'state-corrupt', '');
      return state.schema === SCHEMA ? state : null;
    } catch { return null; }
  }

  async writeState(state) {
    if (state === null) { await fsp.rm(this.stateFile, { force: true }); return; }
    await writeAtomic(this.stateFile, `${JSON.stringify({ schema: SCHEMA, ...state })}\n`);
  }

  currentFromItems(items) {
    const { overrides } = parseOverrides(items);
    return {
      flag: Object.hasOwn(overrides, I18N_FLAG) ? overrides[I18N_FLAG] : undefined,
      locale: typeof items[LOCALE_KEY] === 'string' ? items[LOCALE_KEY] : undefined
    };
  }

  statusSync() {
    try {
      const storage = readStorageSync(this.storageFile);
      const current = this.currentFromItems(storage.items);
      return { ok: true, enabled: current.flag === true, locale: current.locale ?? null,
        managed: Boolean(this.readStateSync()) };
    } catch (error) { return { ok: false, error: error?.code || 'storage-error' }; }
  }

  status() {
    return this.run(async () => {
      try {
        const [state, storage] = await Promise.all([this.readState(), readStorage(this.storageFile)]);
        const current = this.currentFromItems(storage.items);
        return { ok: true, enabled: current.flag === true, locale: current.locale ?? null,
          managed: Boolean(state) };
      } catch (error) { return { ok: false, error: error?.code || 'storage-error' }; }
    });
  }

  async backup(rawText) {
    await fsp.mkdir(this.backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    for (let suffix = 0; ; suffix++) {
      const file = path.join(this.backupDir, `app_storage.json.${stamp}${suffix ? `-${suffix}` : ''}.bak`);
      try { await fsp.writeFile(file, rawText, { encoding: 'utf8', flag: 'wx', mode: 0o600 }); return file; }
      catch (error) { if (error?.code !== 'EEXIST' || suffix > 20) throw error; }
    }
  }

  async enable() {
    return this.run(async () => {
      const { raw, items } = await readStorage(this.storageFile);
      const { overrides } = parseOverrides(items);
      const prior = await this.readState();
      const record = prior || {
        flagPresent: Object.hasOwn(overrides, I18N_FLAG),
        flagOriginal: Object.hasOwn(overrides, I18N_FLAG) ? overrides[I18N_FLAG] : undefined,
        localePresent: Object.hasOwn(items, LOCALE_KEY),
        localeOriginal: Object.hasOwn(items, LOCALE_KEY) ? items[LOCALE_KEY] : undefined,
        enabledAt: new Date().toISOString()
      };
      const next = { ...items,
        [FLAG_OVERRIDES_KEY]: JSON.stringify({ ...overrides, [I18N_FLAG]: true }),
        [LOCALE_KEY]: NATIVE_LOCALE };
      if (raw !== null) await this.backup(raw);
      await writeAtomic(this.storageFile, serialize(next));
      await this.writeState(record);
      return { ok: true, changed: true, storageFile: this.storageFile };
    });
  }

  async disable() {
    return this.run(async () => {
      const record = await this.readState();
      if (!record) return { ok: true, changed: false, storageFile: this.storageFile };
      const { items } = await readStorage(this.storageFile);
      const { overrides, absent } = parseOverrides(items);
      const nextOverrides = { ...overrides };
      const flagOwned = Object.hasOwn(nextOverrides, I18N_FLAG) && nextOverrides[I18N_FLAG] === true;
      if (flagOwned) {
        if (record.flagPresent) nextOverrides[I18N_FLAG] = record.flagOriginal;
        else delete nextOverrides[I18N_FLAG];
      }
      const next = { ...items };
      if (flagOwned) {
        if (!record.flagPresent && !Object.keys(nextOverrides).length) delete next[FLAG_OVERRIDES_KEY];
        else next[FLAG_OVERRIDES_KEY] = JSON.stringify(nextOverrides);
      } else if (absent) delete next[FLAG_OVERRIDES_KEY];
      if (items[LOCALE_KEY] === NATIVE_LOCALE) {
        if (record.localePresent) next[LOCALE_KEY] = record.localeOriginal;
        else delete next[LOCALE_KEY];
      }
      await writeAtomic(this.storageFile, serialize(next));
      await this.writeState(null);
      return { ok: true, changed: true, storageFile: this.storageFile };
    });
  }

  async restoreBackup() {
    return this.run(async () => {
      let names = [];
      try { names = (await fsp.readdir(this.backupDir)).filter(name => /^app_storage\.json\.\d{8}T\d{6}Z(?:-\d+)?\.bak$/.test(name)).sort(); } catch {}
      if (!names.length) throw fail('no-backup', '没有可恢复的 Antigravity 用户存储备份');
      const file = path.join(this.backupDir, names[names.length - 1]);
      const info = await fsp.lstat(file);
      if (info.isSymbolicLink() || !info.isFile()) throw fail('no-backup', '备份文件不是普通文件');
      const raw = await fsp.readFile(file, 'utf8');
      parseJson(raw, 'backup-corrupt', '备份文件不是有效 JSON，已拒绝恢复');
      await writeAtomic(this.storageFile, raw.endsWith('\n') ? raw : `${raw}\n`);
      await this.writeState(null);
      return { ok: true, restored: file };
    });
  }
}

function createNativeI18nStore({ dataDir, platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  return new NativeI18nStore({
    storageFile: appStoragePath({ platform, home, env }),
    stateFile: path.join(dataDir, 'native-i18n-state.json'),
    backupDir: path.join(dataDir, 'native-i18n-backups')
  });
}

module.exports = {
  FLAG_OVERRIDES_KEY, I18N_FLAG, LOCALE_KEY, NATIVE_LOCALE,
  appStoragePath, NativeI18nStore, createNativeI18nStore
};
