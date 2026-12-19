const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  inspectOfficialTarget,
  sha256,
  transformOfficialScript,
  originOf,
  scriptPath,
  localScriptHeaders
} = require('../adapters/desktop/native-i18n');

function fixtureProfile(script) {
  const initializer = 'x7e({enabled:b7e(U,aa),storageService:aa(),appConfigLocale:window.__APP_CONFIG__?.locale||void 0})';
  return {
    version: 'fixture', archiveSHA256: '', scriptSHA256: sha256(script), scriptBytes: script.length,
    initializer, functionName: 'x7e'
  };
}

test('official target inspection selects a profile by app.asar hash without modifying the bundle', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-native-i18n-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'Antigravity.app');
  const exe = path.join(app, 'Contents', 'MacOS', 'Antigravity');
  const archive = path.join(app, 'Contents', 'Resources', 'app.asar');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(exe, 'fixture');
  fs.writeFileSync(archive, 'signed official archive fixture');
  const profiles = [{ version: 'fixture', archiveSHA256: sha256(fs.readFileSync(archive)) }];
  const before = fs.readFileSync(archive);
  const result = inspectOfficialTarget({ id: 'hub', appExe: exe }, { platform: 'darwin', profiles });
  assert.equal(result.state, 'supported');
  assert.equal(result.profile.version, 'fixture');
  assert.deepEqual(fs.readFileSync(archive), before);
});

test('official script replacement requires an exact known response', () => {
  const profile = fixtureProfile(Buffer.from('prefix x7e({enabled:b7e(U,aa),storageService:aa(),appConfigLocale:window.__APP_CONFIG__?.locale||void 0}) suffix'));
  const original = Buffer.from('prefix ' + profile.initializer + ' suffix');
  profile.scriptBytes = original.length;
  profile.scriptSHA256 = sha256(original);
  const changed = transformOfficialScript(original, profile);
  assert.ok(changed);
  assert.match(changed.toString(), /x7e\(\{enabled:true,appConfigLocale:"zh-CN"\}\)/);
  assert.equal((changed.toString().match(/x7e\(/g) || []).length, 1);
  assert.equal(transformOfficialScript(Buffer.from(original + 'x'), profile), null);
  const duplicate = Buffer.from('a' + profile.initializer + 'b' + profile.initializer);
  assert.equal(transformOfficialScript(duplicate, { ...profile, scriptBytes: duplicate.length, scriptSHA256: sha256(duplicate) }), null);
});

test('official request filters are limited to the exact local script and safe headers', () => {
  const profile = { scriptSHA256: '12345678abcdef' };
  assert.equal(originOf('http://127.0.0.1:4311/main.js?v=12345678'), 'http://127.0.0.1:4311');
  assert.equal(originOf('https://127.0.0.1:4311/main.js?v=12345678'), null);
  assert.equal(scriptPath(profile), '/main.js?v=12345678');
  assert.ok(localScriptHeaders([{ name: 'Content-Type', value: 'application/javascript' }, { name: 'ETag', value: 'x' }]));
  assert.equal(localScriptHeaders([{ name: 'Content-Type', value: 'application/javascript' }, { name: 'Set-Cookie', value: 'x' }]), null);
});
