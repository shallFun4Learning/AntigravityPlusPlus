const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { discoverCli, createCliProcessProbe } = require('../adapters/desktop/discovery');
const { proxyVariables } = require('../features/proxy');
const { cliEnvironment, cliArgs, createCliLauncher, cliWorkingDirectoryOptions } = require('../features/cli-launcher');
const { createCliAccounts } = require('../features/cli-accounts');
const { formatStatusLine } = require('../features/cli-statusline');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { Session } = require('../core/session');
const { createDesktopAdapter } = require('../adapters/desktop');
const { createSettings, assertLaunchSettingsMutable } = require('../core/settings');
const { AccountStore } = require('../core/accounts');
const { createAccountManager } = require('../core/account-manager');
const posix = { skip: process.platform === 'win32' };

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('CLI discovery accepts an explicit executable without scanning other installations', posix, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-cli-discovery-'));
  const executable = path.join(root, 'agy');
  fs.writeFileSync(executable, '#!/bin/sh\n');
  fs.chmodSync(executable, 0o700);
  try {
    const target = discoverCli(executable, { platform: 'darwin', home: root, env: {} });
    assert.equal(target.appExe, executable);
    assert.equal(target.installSource, 'custom');
    assert.equal(target.exists, true);
    assert.equal(target.capabilities.cdp, false);
    assert.equal(target.capabilities.cli, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('CLI discovery only reads the active installation when a regular agy is missing', posix, t => {
  const home = temporary(t);
  const options = { home, platform: 'darwin', arch: 'arm64', env: {}, systemDirs: [] };
  const root = path.join(home, '.t3', 'tools', 'antigravity-acp', 'darwin-arm64');
  const pointer = path.join(root, 'active.json');
  const cli = path.join(root, 'versions', 'release-1', 'antigravity');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, 'fixture', { mode: 0o700 });
  assert.equal(discoverCli('', options).exists, false, 'inactive versions are not scanned');
  fs.writeFileSync(pointer, '{"releaseId":"../parent"}');
  assert.equal(discoverCli('', options).exists, false);
  fs.writeFileSync(pointer, '{"releaseId":"release-1"}');
  assert.equal(discoverCli('', options).appExe, cli);
  assert.equal(discoverCli('', options).installSource, 't3');
  assert.equal(fs.readFileSync(pointer, 'utf8'), '{"releaseId":"release-1"}');
  const regular = path.join(home, '.local', 'bin', 'agy');
  fs.mkdirSync(path.dirname(regular), { recursive: true });
  fs.writeFileSync(regular, 'fixture', { mode: 0o700 });
  assert.equal(discoverCli('', options).appExe, regular);
  assert.equal(discoverCli('', options).installSource, 'system');
  assert.equal(discoverCli('', { ...options, platform: 'win32' }).exists, false);
  assert.equal(discoverCli(path.join(home, 'missing'), options).exists, false);
});

test('CLI environment injects proxy only for the current session and clears inherited values', () => {
  const env = cliEnvironment('/tmp/agpp-cli-home', { port: 7890, enableProxy: false }, {
    ...proxyVariables(9999), AGY_ACP_FORCE_FILE_STORAGE: '1', KEEP_ME: 'yes'
  });
  assert.equal(env.HTTP_PROXY, undefined);
  assert.equal(env.ALL_PROXY, undefined);
  assert.equal(env.AGY_ACP_FORCE_FILE_STORAGE, undefined);
  assert.equal(env.KEEP_ME, 'yes');
  assert.equal(env.HOME, '/tmp/agpp-cli-home');
  assert.equal(env.GEMINI_HOME, path.join(env.HOME, '.gemini'));
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  assert.deepEqual(cliArgs({ enableCliStatusLine: false }), []);
  const args = cliArgs({ enableCliStatusLine: true });
  assert.deepEqual(args.slice(0, 1), ['--settings']);
  assert.match(args[1], /statusLine/);
});

test('CLI status line keeps 5h, weekly and real zero distinct', () => {
  const result = formatStatusLine({
    model: { id: 'gemini-3', display_name: 'Gemini 3' },
    context_window: { used_percentage: 14.2 },
    quota: {
      'gemini-5h': { remaining_fraction: 0 },
      'gemini-weekly': { remaining_fraction: 0.42 }
    },
    terminal_width: 120
  }, { color: false, now: Date.now() });
  assert.match(result, /Gemini 3/);
  assert.match(result, /5h 0%/);
  assert.match(result, /周 42%/);
  assert.equal(result.includes('状态不可用'), false);
});

test('CLI settings survive restart and stay immutable while running', t => {
  const root = temporary(t);
  const file = path.join(root, 'settings.json');
  const settings = createSettings(file);
  assert.equal(settings.get().enableCliStatusLine, true);
  const patch = { targetApp: 'cli', customCliPath: path.join(root, 'agy'), enableCliStatusLine: false, cliWorkingDirectory: root };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'targetApp') assert.doesNotThrow(() => assertLaunchSettingsMutable({ [key]: value }, settings.get(), 'running'));
    else assert.throws(() => assertLaunchSettingsMutable({ [key]: value }, settings.get(), 'running'), /退出/);
  }
  assert.deepEqual(settings.update(patch), createSettings(file).get());
});

test('CLI status line filters private fields, model families and unknown amounts', () => {
  const input = {
    email: 'private@example.com', conversation_title: 'sensitive', transcript_path: '/private/path',
    model: { id: 'gemini', display_name: 'Gemini' },
    context_window: { used_percentage: 0.1 },
    quota: {
      'gemini-weekly': { remaining_fraction: 0.9378, reset_in_seconds: 90000 },
      'gemini-session': { remaining_fraction: null, reset_in_seconds: 5400 },
      'claude-session': { remaining_fraction: 0.11 }
    }
  };
  assert.equal(formatStatusLine(input), 'Gemini · 上下文 <1% · 5h — ↻1h30m · 周 94% ↻1d1h');
  assert.equal(formatStatusLine({ ...input, terminal_width: 42 }), '上下文 <1% · 5h — · 周 94%');
  assert.equal(formatStatusLine({ quota: { weekly: { disabled: true }, '5h': { remaining_amount: 7 } } }), '5h 7 · 周 停用');
  assert.equal(formatStatusLine(null), 'CLI · 状态不可用');
  const file = require.resolve('../features/cli-statusline');
  const result = execFileSync(process.execPath, [file], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  assert.equal(result.trim(), formatStatusLine(input));
  assert.match(formatStatusLine(input, { color: true }), /\x1b\[36m.*\x1b\[32m/);
});

test('CLI launch, reattach and stop affect only the owned terminal child', posix, async t => {
  const root = path.join(temporary(t), "owner's test");
  const home = path.join(root, 'home');
  const cwd = path.join(root, "project's files");
  fs.mkdirSync(cwd, { recursive: true });
  const executable = path.join(root, 'synthetic-cli.sh');
  const marker = path.join(cwd, 'marker');
  fs.writeFileSync(executable, [
    '#!/bin/sh',
    'printf "%s\\n" "$PWD" "$HTTP_PROXY" "$HOME" "$1" "$2" > marker',
    'exec /bin/sleep 30'
  ].join('\n'), { mode: 0o700 });
  const other = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  let helper;
  const launcher = createCliLauncher(root, {
    platform: 'darwin', home, timeoutMs: 5000, verifyExecutable: async file => file,
    open: async file => {
      assert.equal(fs.statSync(file).mode & 0o777, 0o700);
      helper = spawn('/bin/sh', [file], { stdio: 'ignore' });
    }
  });
  try {
    const settings = { cliWorkingDirectory: cwd, port: 7890, enableProxy: true, enableCliStatusLine: true };
    const result = await launcher.launch({ appExe: executable }, settings);
    assert.ok(result.pid > 0);
    for (let i = 0; i < 40 && !fs.existsSync(marker); i++) await delay(50);
    const [folder, proxy, userHome, flag, arg] = fs.readFileSync(marker, 'utf8').split('\n');
    assert.equal(fs.realpathSync(folder), fs.realpathSync(cwd));
    assert.equal(proxy, 'http://127.0.0.1:7890');
    assert.equal(userHome, home);
    assert.equal(flag, '--settings');
    const command = JSON.parse(arg).statusLine.command;
    const output = execFileSync('/bin/sh', ['-c', command], {
      input: '{"context_window":{"used_percentage":30}}', encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' }
    });
    assert.equal(output.trim(), '上下文 30%');
    assert.equal(launcher.running(), true);
    const reattached = createCliLauncher(root, { platform: 'darwin', home });
    assert.equal(reattached.running(), true);
    await assert.rejects(launcher.launch({ appExe: executable }, settings), /已在运行/);
    assert.deepEqual(await reattached.stop({ cancelled: () => true }), { ok: false });
    assert.equal(reattached.running(), true);
    assert.deepEqual(await reattached.stop(), { ok: true });
    assert.equal(launcher.running(), false);
    assert.equal(other.exitCode, null);
    assert.equal(other.signalCode, null);
    assert.deepEqual(fs.readdirSync(launcher.root), []);
  } finally {
    if (launcher.running()) await launcher.stop();
    for (const child of [helper, other]) {
      if (child && child.exitCode === null && !child.signalCode) {
        const done = once(child, 'close');
        child.kill();
        await done;
      }
    }
  }
});

test('a rejected CLI, canceled launch, timeout or quick exit leaves no runnable requests', posix, async t => {
  const root = temporary(t);
  const options = { platform: 'darwin', home: root, timeoutMs: 80, verifyExecutable: async exe => exe };
  const target = { appExe: '/usr/bin/false' };
  const settings = { cliWorkingDirectory: root };
  const rejected = createCliLauncher(root, { ...options, verifyExecutable: async () => { throw new Error('signature'); }, open: assert.fail });
  await assert.rejects(rejected.launch(target, settings), /signature/);
  await assert.rejects(rejected.launch(target, { cliWorkingDirectory: 'missing' }), /工作目录/);
  const canceled = createCliLauncher(root, { ...options, open: async () => { throw new Error('failed'); } });
  await assert.rejects(canceled.launch(target, settings), /无法打开/);
  const timedOut = createCliLauncher(root, { ...options, open: async () => {} });
  await assert.rejects(timedOut.launch(target, settings), /未收到/);
  const early = createCliLauncher(root, { ...options, timeoutMs: 4000,
    open: async file => { await once(spawn('/bin/sh', [file], { stdio: 'ignore' }), 'close'); } });
  await assert.rejects(early.launch(target, settings), /立即退出/);
  assert.equal(early.running(), false);
  assert.deepEqual(fs.readdirSync(early.root), []);
});

test('CLI sessions skip CDP on launch, reattach, restart and close', async () => {
  const cli = { id: 'cli', exists: true, name: 'CLI', capabilities: { cdp: false } };
  let active = false;
  const adapter = createDesktopAdapter(false, { cliLauncher: {
    ensureReady() {}, verifyExecutable: async file => file,
    running: () => active, launch: async () => { active = true; return { pid: 1234 }; },
    stop: async () => { active = false; return { ok: true }; }
  } });
  adapter.resolveTarget = () => cli;
  const make = () => new Session({
    settings: { get: () => ({ targetApp: 'cli' }) }, desktop: adapter, events: { log() {}, publish() {} },
    cdp: { preparePort: assert.fail, start: assert.fail, stop: assert.fail }, onStart: assert.fail, host: { hide() {} }
  });
  const first = make();
  assert.equal((await first.launch('cli')).ok, true);
  assert.equal(first.snapshot().pid, 1234);
  await first.close('test');
  assert.equal(active, true);
  const second = make();
  await second.attachExisting();
  assert.equal(second.phase, 'running');
  const preflight = adapter.checkCli;
  adapter.checkCli = async () => { throw new Error('CLI no longer available'); };
  assert.equal((await second.cleanAndLaunch('cli')).code, 'CLI_PRECHECK_FAILED');
  assert.equal(second.phase, 'running');
  assert.equal(active, true);
  adapter.checkCli = preflight;
  assert.equal((await second.cleanAndLaunch('cli')).ok, true);
  assert.equal((await second.stopOnly('cli')).ok, true);
  assert.equal(active, false);
});

test('CLI takeover waits without starting, attaches after an external launch, and keeps waiting after exit', async t => {
  let count = 0;
  let spawnCount = 0;
  let stopCount = 0;
  const target = { id: 'cli', name: 'Antigravity CLI', appExe: '/synthetic/agy', exists: true, capabilities: { cdp: false } };
  const desktop = {
    resolveTarget: () => target,
    listExternalCli: async () => count ? [{ pid: 123, startedAt: 0, installSource: 'custom' }] : [],
    running: async () => count > 0,
    launchCli: async () => { spawnCount++; return { pid: 1 }; },
    stop: async () => { stopCount++; return { ok: true }; }
  };
  const session = new Session({
    targetId: 'cli',
    settings: { get: () => ({ targetApp: 'cli' }) },
    desktop,
    events: { log() {}, publish() {} },
    cdp: null,
    host: { hide() {} },
    cliWatchIntervalMs: 10
  });
  t.after(() => session.close('test'));

  assert.deepEqual(session.setCliWatch(true), { ok: true });
  assert.equal(session.phase, 'waiting');
  assert.equal(spawnCount, 0);
  await delay(40);
  count = 1;
  for (let i = 0; i < 20 && session.phase !== 'running'; i++) await delay(20);
  assert.equal(session.phase, 'running');
  assert.equal(session.snapshot(target).watchOnly, true);
  assert.equal(session.snapshot(target).source, 'external');
  assert.equal(session.snapshot(target).managed, false);
  assert.equal(session.snapshot(target).processCount, 1);
  assert.equal((await session.launch('cli')).code, 'CLI_WATCH_ACTIVE');

  count = 0;
  for (let i = 0; i < 20 && session.phase !== 'waiting'; i++) await delay(20);
  assert.equal(session.phase, 'waiting');
  assert.equal(session.snapshot(target).watchOnly, true);
  assert.deepEqual(session.setCliWatch(false), { ok: true });
  assert.equal(session.phase, 'idle');
  assert.equal(spawnCount, 0);
  assert.equal(stopCount, 0);
});

test('external CLI probe matches only verified same-user CLI executables', posix, async t => {
  const root = temporary(t);
  const cli = path.join(root, 'agy');
  fs.writeFileSync(cli, '#!/bin/sh\n', { mode: 0o700 });
  const verified = [];
  const probe = createCliProcessProbe(async file => { verified.push(file); return file; }, {
    platform: 'darwin', home: root, arch: 'arm64', uid: 501, env: {}, systemDirs: [],
    execute: async () => ({ stdout: ' 501 501  S  Sat Dec 19 00:17:48 2026  ' + cli + '\n 502 501  S  Sat Dec 19 00:17:48 2026  /tmp/other-agy\n' })
  });
  const processes = await probe({ customCliPath: cli });
  assert.equal(processes.length, 1);
  assert.equal(processes[0].pid, 501);
  assert.deepEqual(verified, [fs.realpathSync(cli)]);
  assert.equal((await probe({ customCliPath: cli })).length, 1);
});

function fixture(t, options = {}) {
  const root = temporary(t);
  const home = path.join(root, 'home');
  const destination = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const calls = [];
  const session = {
    phase: 'idle', generation: 0, host: { show: () => calls.push('show') },
    async launch(target) {
      calls.push('launch');
      assert.equal(target, 'cli');
      this.generation++;
      if (options.failure?.()) { this.phase = 'error'; return { ok: false, error: 'synthetic failure' }; }
      this.activeTarget = { id: 'cli' };
      this.phase = 'running';
      return { ok: true };
    },
    async stopOnly(target) {
      assert.equal(target, 'cli');
      calls.push('stop');
      this.phase = 'idle';
      this.generation++;
      this.activeTarget = null;
      return { ok: true };
    }
  };
  const running = () => session.phase === 'running';
  const store = new AccountStore(root);
  const settings = createSettings(path.join(root, 'settings.json'));
  settings.update({ targetApp: 'hub', port: 7897 });
  const info = { id: 'cli', name: 'Antigravity CLI', exists: true, appExe: '/synthetic/agy' };
  const launcher = { root, home, running, ensureReady() {}, verifyExecutable: async file => file };
  const loginChecks = [];
  const cliAccounts = createCliAccounts(launcher, async (exe, args, opts) => {
    loginChecks.push({ exe, args, opts });
    return options.check?.(loginChecks.length, opts) || { stdout: 'Signed in as CLI@example.com', stderr: '' };
  });
  const manager = createAccountManager({
    store, settings, session, cliAccounts: options.unsupported ? null : cliAccounts,
    desktop: { resolveTarget: () => ({ ...info }), running, stop: assert.fail },
    events: { log: (...args) => calls.push(args), publish() {} },
    credentialReader: assert.fail, credentialWriter: assert.fail, identityReader: assert.fail, fetchImpl: assert.fail
  });
  const selected = manager.add({ email: 'cli@example.com', accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh' });
  const previous = manager.add({ email: 'previous@example.com', accessToken: 'synthetic-other' });
  store.setCurrent(previous.id, 'hub');
  return { root, home, destination, calls, loginChecks, cliAccounts, settings, info, manager, session, store, selected, previous };
}

test('CLI verifies in a disposable home before switching and never calls desktop credential handlers', posix, async t => {
  const f = fixture(t);
  const result = await f.manager.switch(f.selected.id, 'cli');
  assert.equal(result.emailVerified, true);
  assert.equal(f.loginChecks.length, 2);
  const [preflight, confirm] = f.loginChecks;
  assert.deepEqual(preflight.args, ['login', '--status']);
  assert.equal(preflight.opts.env.HTTP_PROXY, 'http://127.0.0.1:7897');
  assert.notEqual(preflight.opts.env.HOME, f.home);
  assert.equal(fs.existsSync(preflight.opts.env.HOME), false);
  assert.equal(confirm.opts.env.HOME, f.home);
  assert.equal(f.manager.current('cli').account.id, f.selected.id);
  assert.equal(f.manager.current('hub').account.id, f.previous.id);
  assert.equal(JSON.parse(fs.readFileSync(f.destination, 'utf8')).id_token_email, f.selected.email);
  assert.equal(fs.statSync(f.destination).mode & 0o777, 0o600);
  const imported = await f.manager.importCurrent('cli');
  assert.equal(imported.account.email, f.selected.email);
  assert.doesNotMatch(JSON.stringify([result, imported, f.calls]), /synthetic-access|synthetic-refresh/);
});

test('missing, unsupported and invalid CLI targets cannot fall through to desktop login', async t => {
  for (const unsupported of [true, false]) {
    const f = fixture(t, { unsupported });
    f.info.exists = unsupported;
    await assert.rejects(f.manager.switch(f.selected.id, 'cli'), /不支持|请先配置/);
    await assert.rejects(f.manager.importCurrent('cli'), /不支持|请先配置/);
    await assert.rejects(f.manager.switch(f.selected.id, 'other'), /未知/);
    assert.equal(f.loginChecks.length, 0);
    assert.equal(fs.existsSync(f.home), false);
  }
});

test('failed CLI preflight is redacted and leaves running accounts untouched', posix, async t => {
  const f = fixture(t, { check() { throw new Error('synthetic-private-output'); } });
  await f.session.launch('cli');
  f.store.setCurrent(f.previous.id, 'cli');
  await assert.rejects(f.manager.switch(f.selected.id, 'cli'), /重新授权/);
  assert.equal(f.manager.switchStatus.stage, 'checking');
  assert.equal(f.manager.current('cli').account.id, f.previous.id);
  assert.equal(f.calls.includes('stop'), false);
  assert.equal(fs.existsSync(f.destination), false);
  assert.equal(fs.existsSync(f.loginChecks[0].opts.env.HOME), false);
  assert.doesNotMatch(JSON.stringify([f.manager.switchStatus, f.calls]), /synthetic-private/);
});

test('a changed CLI executable during preflight prevents shutdown', posix, async t => {
  const f = fixture(t, { check() { f.info.appExe = '/another/agy'; } });
  await f.session.launch('cli');
  await assert.rejects(f.manager.switch(f.selected.id, 'cli'), /已改变/);
  assert.equal(f.calls.includes('stop'), false);
  assert.equal(fs.existsSync(f.destination), false);
});

test('an unlisted CLI profile is restored byte-for-byte when startup fails', posix, async t => {
  let fail = false;
  const f = fixture(t, { failure: () => { const next = fail; fail = false; return next; } });
  await f.session.launch('cli');
  fs.mkdirSync(path.dirname(f.destination), { recursive: true, mode: 0o700 });
  const before = Buffer.from('old local file\n');
  fs.writeFileSync(f.destination, before);
  fail = true;
  await assert.rejects(f.manager.switch(f.selected.id, 'cli'), /synthetic failure/);
  assert.deepEqual(fs.readFileSync(f.destination), before);
  assert.equal(f.manager.current('cli').account, null);
  assert.equal(f.manager.switchStatus.state, 'failed');
  assert.equal(f.session.phase, 'running');
  assert.deepEqual(f.calls.filter(item => typeof item === 'string'), ['launch', 'stop', 'launch', 'launch']);
});

test('a failed first CLI launch restores a missing file and the previous launch target', posix, async t => {
  const f = fixture(t, { failure: () => true });
  await assert.rejects(f.manager.switch(f.selected.id, 'cli'), /synthetic failure/);
  assert.equal(fs.existsSync(f.destination), false);
  assert.equal(f.settings.get().targetApp, 'hub');
});

test('rollback refuses to overwrite concurrent changes and reports the conflict', posix, async t => {
  const f = fixture(t, { failure() { fs.writeFileSync(f.destination, 'external'); return true; } });
  await assert.rejects(f.manager.switch(f.selected.id, 'cli'), /自动恢复未完成.*其他进程/);
  assert.equal(fs.readFileSync(f.destination, 'utf8'), 'external');
  assert.equal(f.manager.switchStatus.state, 'failed');
  assert.equal(f.manager.current('hub').account.id, f.previous.id);
});

test('a CLI success without an email never sets a verified badge', posix, async t => {
  const f = fixture(t, { check: () => ({ stdout: 'Signed in' }) });
  const result = await f.manager.switch(f.selected.id, 'cli');
  assert.equal(result.emailVerified, false);
  assert.equal(f.manager.switchStatus.emailVerified, false);
  assert.equal(f.manager.current('cli').account, null);
  assert.doesNotMatch(JSON.stringify(f.calls), /已核实/);
  assert.ok(f.calls.includes('show'));
});

test('a mismatch or replaced session never rewrites or stops an already launched CLI', posix, async t => {
  for (const changed of [false, true]) {
    const f = fixture(t, { check(n) {
      if (n !== 2) return;
      if (changed) f.session.generation++;
      else return { stdout: 'Signed in as someone@example.com' };
    } });
    f.store.setCurrent(f.previous.id, 'cli');
    await assert.rejects(f.manager.switch(f.selected.id, 'cli'), /不一致|发生变化/);
    assert.equal(f.manager.current('cli').account, null);
    assert.equal(f.manager.current('hub').account.id, f.previous.id);
    assert.equal(f.manager.switchStatus.stage, 'verifying');
    assert.equal(f.calls.includes('stop'), false);
    assert.equal(f.session.phase, 'running');
    assert.ok(f.calls.includes('show'));
  }
});

test('CLI import is read-only and rejects unsafe directory and file links', posix, async t => {
  const f = fixture(t);
  await assert.rejects(f.manager.importCurrent('cli'), /未找到/);
  assert.equal(fs.existsSync(f.home), false);
  const other = path.join(f.root, 'other');
  fs.mkdirSync(other);
  fs.mkdirSync(f.home);
  const dir = path.join(f.home, '.gemini');
  fs.symlinkSync(other, dir);
  await assert.rejects(f.manager.switch(f.selected.id, 'cli'), /目录无效/);
  fs.unlinkSync(dir);
  fs.mkdirSync(path.dirname(f.destination), { recursive: true, mode: 0o700 });
  fs.symlinkSync(path.join(other, 'missing'), f.destination);
  await assert.rejects(f.manager.importCurrent('cli'), /登录文件无效/);
  assert.deepEqual(fs.readdirSync(other), []);
  assert.equal(f.loginChecks.length, 0);
});

test('working directory detection checks both roots without reading projects or changing the default cwd', t => {
  const root = temporary(t);
  const home = path.join(root, 'user space');
  const worktrees = path.join(home, '.t3', 'worktrees');
  assert.equal(cliWorkingDirectoryOptions({ home }).system.accessible, false);
  assert.equal(fs.existsSync(home), false, 'discovery must not create a user directory');
  fs.mkdirSync(home);
  assert.deepEqual(cliWorkingDirectoryOptions({ home }), {
    system: { path: home, accessible: true }, t3: { path: worktrees, accessible: false }
  });
  assert.equal(fs.existsSync(path.join(home, '.t3')), false);
  fs.mkdirSync(path.dirname(worktrees));
  fs.writeFileSync(worktrees, 'not a directory');
  assert.equal(cliWorkingDirectoryOptions({ home }).t3.accessible, false);
  fs.unlinkSync(worktrees);
  fs.mkdirSync(worktrees);
  const both = cliWorkingDirectoryOptions({ home });
  assert.equal(both.system.accessible, true);
  assert.deepEqual(both.t3, { path: worktrees, accessible: true });
  const launcher = createCliLauncher(root, { home, platform: 'darwin' });
  assert.equal(launcher.ensureReady({}), path.join(launcher.root, 'workspace'));
  for (const cwd of [home, worktrees, root]) assert.equal(launcher.ensureReady({ cliWorkingDirectory: cwd }), cwd);
  assert.deepEqual(fs.readdirSync(worktrees), []);
  fs.rmdirSync(worktrees);
  assert.equal(cliWorkingDirectoryOptions({ home }).t3.accessible, false);
  assert.throws(() => launcher.ensureReady({ cliWorkingDirectory: worktrees }), /工作目录/);
  assert.equal(fs.existsSync(worktrees), false);
});
