const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Session } = require('../core/session');
const { SessionManager, TARGETS } = require('../core/session-manager');
const { createAccountManager } = require('../core/account-manager');
const { AccountStore } = require('../core/accounts');
const { createApplication } = require('../desktop/application');
const { clientCdpPort, CdpHub } = require('../adapters/desktop/cdp');

function createChild(pid) {
  const child = Object.assign(new EventEmitter(), { pid, exitCode: null });
  process.nextTick(() => child.emit('spawn'));
  return child;
}

function clients(t, runningIds = []) {
  const settings = { get: () => ({ port: 7890, enableProxy: true, targetApp: 'cli' }) };
  const running = new Set(runningIds);
  const eventsSent = [];
  const calls = [];
  const events = { publish: packet => eventsSent.push(packet), log() {} };
  const host = { hide() {} };
  let pid = 100;
  const desktop = {
    resolveTarget(id) {
      return { id, name: id, appExe: id, exists: true, profile: id + '-profile', capabilities: { cdp: id !== 'cli' } };
    },
    async detectRunningTarget(id) {
      calls.push(['detect', id]);
      return running.has(id) ? desktop.resolveTarget(id) : null;
    },
    async running(target) { return running.has(target.id); },
    async stop(target) {
      calls.push(['stop', target.id]);
      running.delete(target.id);
      return { ok: true };
    },
    async launchCli(target) {
      calls.push(['terminal', target.id]);
      running.add(target.id);
      return { pid: ++pid };
    }
  };
  const sessions = {};
  for (const id of TARGETS) {
    const cdp = id === 'cli' ? null : {
      port: clientCdpPort(id), status: { cdpSockets: 0 },
      start() { calls.push(['cdp-start', id]); },
      async stop() { calls.push(['cdp-stop', id]); this.status.cdpSockets = 0; }
    };
    sessions[id] = new Session({
      targetId: id, settings, desktop, cdp, host, events,
      spawnProcess(exe, args) {
        assert.equal(exe, id);
        calls.push(['spawn', id, args]);
        running.add(id);
        return createChild(++pid);
      }
    });
  }
  const manager = new SessionManager({ sessions, desktop, settings, events });
  t.after(() => manager.close('done'));
  return { manager, calls, sessions, eventsSent, running, desktop };
}

test('three simultaneous starts, one targeted restart and one exit leave peer sessions attached', async t => {
  const { manager, calls, sessions, eventsSent } = clients(t);
  const results = await Promise.all(TARGETS.map(id => manager.launch(id)));
  assert.ok(results.every(result => result.ok));
  const first = manager.snapshot();
  assert.equal(first.activeTarget, 'cli');
  for (const id of TARGETS) {
    assert.equal(first.sessions[id].managed, true);
    assert.equal(first.sessions[id].activeTarget, id);
    assert.equal(first.sessions[id].phase, 'running');
  }
  assert.equal(new Set(TARGETS.map(id => first.sessions[id].pid)).size, 3);
  assert.deepEqual(eventsSent.at(-1).sessions, first.sessions);
  assert.ok(eventsSent.every((event, i) => event.sessionRevision === i + 1));
  const ports = calls.filter(([op]) => op === 'spawn').map(([, , args]) => args.find(arg => arg.startsWith('--remote-debugging-port=')));
  assert.equal(new Set(ports).size, 2);
  assert.equal((await manager.launch('hub')).alreadyRunning, true);
  const old = sessions.ide.child;
  assert.equal((await manager.cleanAndLaunch('ide')).ok, true);
  old.emit('exit');
  assert.notEqual(manager.snapshot().sessions.ide.pid, first.sessions.ide.pid);
  assert.deepEqual(manager.snapshot().sessions.hub, first.sessions.hub);
  assert.deepEqual(manager.snapshot().sessions.cli, first.sessions.cli);
  assert.deepEqual(calls.filter(([action]) => action === 'stop'), [['stop', 'ide']]);
  assert.deepEqual(calls.filter(([action]) => action === 'cdp-stop'), [['cdp-stop', 'ide']]);
  sessions.hub.child.emit('exit');
  await sessions.hub.finishing;
  assert.equal(manager.snapshot().sessions.hub.phase, 'idle');
  assert.equal(manager.snapshot().sessions.ide.managed, true);
  assert.equal(manager.snapshot().sessions.cli.managed, true);
  assert.equal((await manager.stopOnly('cli')).ok, true);
  assert.equal(manager.snapshot().sessions.ide.managed, true);
  assert.equal(manager.snapshot().sessions.cli.managed, false);
});

test('startup checks every target, distinguishes observed processes from managed clients and only detaches on shutdown', async t => {
  const { manager, sessions, calls, running } = clients(t, TARGETS);
  await manager.attachExisting();
  assert.deepEqual(calls.filter(([op]) => op === 'detect').map(([, id]) => id).sort(), ['cli', 'hub', 'ide']);
  assert.equal(manager.snapshot().sessions.hub.clientRunning, true);
  assert.equal(manager.snapshot().sessions.hub.managed, false);
  assert.equal(manager.snapshot().sessions.hub.source, 'attached');
  assert.equal(manager.snapshot().sessions.cli.managed, true);
  sessions.ide.cdp.status.cdpSockets = 1;
  assert.equal(manager.snapshot().sessions.hub.cdpSockets, 0);
  assert.equal(manager.snapshot().sessions.ide.managed, true);
  assert.equal((await manager.close('exit')).ok, true);
  assert.equal(running.size, 3);
  assert.ok(!calls.some(([op]) => op === 'stop' || op === 'spawn'));
  assert.equal((await manager.launch('hub')).ok, false);
});

test('foreground rescan ignores duplicate requests, pending switches and stale discovery results', async t => {
  const { manager, calls, desktop, sessions } = clients(t);
  const hold = Promise.withResolvers();
  let locked = 'cli';
  manager.canAttach = id => id !== locked;
  desktop.detectRunningTarget = async id => {
    calls.push(['detect', id]);
    await hold.promise;
    return desktop.resolveTarget(id);
  };
  const rescan = manager.attachExisting();
  const duplicate = manager.attachExisting();
  assert.deepEqual(calls, [['detect', 'hub'], ['detect', 'ide']]);
  assert.equal((await manager.launch('hub')).ok, true);
  const fresh = manager.snapshot().sessions.hub;
  assert.equal(fresh.source, 'launched');
  locked = 'ide';
  hold.resolve();
  await Promise.all([rescan, duplicate]);
  assert.deepEqual(manager.snapshot().sessions.hub, fresh);
  assert.equal(sessions.ide.phase, 'idle');
  assert.equal(sessions.cli.phase, 'idle');
  locked = null;
  await manager.attachExisting();
  assert.equal(sessions.ide.snapshot().source, 'attached');
  assert.equal(sessions.cli.snapshot().source, 'attached');
  assert.deepEqual(calls.filter(([op]) => op === 'cdp-start'), [['cdp-start', 'hub'], ['cdp-start', 'ide']]);
});

test('an external process found at launch is tracked without respawning or stopping any client', async t => {
  const { manager, calls, sessions } = clients(t, ['ide']);
  assert.equal((await manager.launch('hub')).ok, true);
  const before = manager.snapshot().sessions.hub;
  assert.equal((await manager.launch('ide')).code, 'PROCESS_CONFLICT');
  assert.equal(sessions.ide.snapshot().clientRunning, true);
  assert.equal(sessions.ide.snapshot().managed, false);
  sessions.ide.cdp.status.cdpSockets = 1;
  assert.equal(sessions.ide.snapshot().managed, true);
  assert.deepEqual(manager.snapshot().sessions.hub, before);
  assert.equal(calls.filter(([op]) => op === 'spawn').length, 1);
  assert.ok(!calls.some(([op]) => op === 'stop'));
});

test('an IDE account switch and verification only restart the IDE while other clients continue running', async t => {
  const { manager, calls, desktop } = clients(t);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agpp-session-switch-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = new AccountStore(dataDir);
  const writes = [];
  const account = store.add({ email: 'fixture@example.com', accessToken: 'fixture' });
  const accounts = createAccountManager({
    store, settings: manager.settings, session: manager, desktop, events: manager.events,
    configure: async () => {}, verificationDelays: [0], confirmationDelay: 0,
    credentialWriter: async ({ target }) => writes.push(target),
    identityReader: async ({ target }) => {
      assert.equal(target, 'ide');
      return account.email;
    }
  });
  await Promise.all(TARGETS.map(id => manager.launch(id)));
  const before = manager.snapshot().sessions;
  assert.ok((await accounts.switch(account.id, 'ide')).ok);
  assert.deepEqual(writes, ['ide']);
  assert.deepEqual(calls.filter(([op]) => op === 'stop'), [['stop', 'ide']]);
  const after = manager.snapshot().sessions;
  assert.deepEqual(after.hub, before.hub);
  assert.deepEqual(after.cli, before.cli);
  assert.notEqual(after.ide.pid, before.ide.pid);
  assert.equal(store.current('ide').id, account.id);
  await assert.rejects(accounts.remove(account.id), /正在使用/);
  await manager.stopOnly('ide');
  await accounts.remove(account.id);
  assert.ok(manager.snapshot().sessions.hub.managed && manager.snapshot().sessions.cli.managed);
});

test('a pending or failed launch only locks the requested target', async t => {
  const { manager, sessions, desktop, calls } = clients(t);
  const hold = Promise.withResolvers();
  desktop.launchCli = () => hold.promise;
  const pending = manager.launch('cli');
  assert.equal((await manager.launch('cli')).ok, false);
  assert.equal((await manager.launch('ide')).ok, true);
  assert.equal((await manager.launch('hub')).ok, true);
  hold.reject(new Error('fixture failure'));
  assert.equal((await pending).ok, false);
  assert.equal(manager.snapshot().sessions.cli.phase, 'error');
  assert.ok(manager.snapshot().sessions.hub.managed);
  assert.ok(manager.snapshot().sessions.ide.managed);
  assert.equal((await manager.cleanAndLaunch('constructor')).ok, false);
  assert.equal((await sessions.hub.launch('ide')).code, 'TARGET_CHANGED');
  assert.equal((await sessions.cli.launch('hub')).code, 'TARGET_CHANGED');
  assert.deepEqual(calls.filter(([action]) => action === 'stop'), []);
});

test('CDP port ranges never overlap, and pinned sessions ignore stale profile ports', async () => {
  for (const base of [1, 9333, 65516, 65517, 65535, 'invalid']) {
    const hub = clientCdpPort('hub', base);
    const ide = clientCdpPort('ide', base);
    assert.ok(hub > 0 && hub <= 65535 && ide > 0 && ide <= 65535);
    assert.ok(Math.abs(hub - ide) >= 10);
  }
  const hub = new CdpHub({ port: 9333, target: 'hub' });
  hub.pinnedPort = true;
  hub.readActivePort = () => 9343;
  const queried = [];
  hub.queryTargetsOnPort = async port => { queried.push(port); throw new Error('not ready'); };
  await assert.rejects(hub.findTargets(), /not ready/);
  assert.deepEqual(queried, [9333]);
  hub.pinnedPort = false;
  hub.queryTargetsOnPort = async port => port === 9343 ? [] : ['desktop'];
  assert.deepEqual(await hub.findTargets(), ['desktop']);
});

test('an exhausted desktop port range never connects to another client or prevents launching the IDE', async t => {
  const { manager, sessions, calls } = clients(t);
  sessions.hub.cdp.preparePort = async () => {
    sessions.hub.cdp.status.cdpError = 'ports in use';
    return { port: 9333, maxPort: 9342, exhausted: true };
  };
  await Promise.all([manager.launch('hub'), manager.launch('ide')]);
  const { hub, ide } = manager.snapshot().sessions;
  assert.ok(hub.managed && ide.managed);
  assert.equal(hub.cdpError, 'ports in use');
  assert.equal(hub.cdpLoopRunning, false);
  assert.equal(ide.cdpError, '');
  const args = calls.find(([op, target]) => op === 'spawn' && target === 'hub')[2];
  assert.ok(!args.some(arg => arg.startsWith('--remote-debugging-')));
  assert.ok(args.some(arg => arg.startsWith('--proxy-server=')));
  assert.deepEqual(calls.filter(([op]) => op === 'cdp-start'), [['cdp-start', 'ide']]);
});

test('HTTP actions and settings use the requested session even when another target is selected', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agpp-parallel-'));
  const app = createApplication({ rootDir: path.resolve(__dirname, '..'), dataDir, native: true, testMode: true });
  t.after(async () => {
    await app.close('test');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const ids = process.platform === 'darwin' ? TARGETS : ['hub', 'ide'];
  const specs = Object.fromEntries(ids.map(id => [id, { id, appExe: id, exists: true, name: id, capabilities: { cdp: id !== 'cli' } }]));
  app.desktop.resolveTarget = id => specs[id] || specs.hub;
  app.desktop.discoverAllTargets = () => specs;
  const calls = [];
  let pid = 101;
  for (const id of ['hub', 'ide']) {
    const cdp = app.cdpByTarget[id];
    cdp.preparePort = async () => ({ port: cdp.port });
    cdp.start = () => {
      cdp.status.cdpSockets = 1;
      cdp.onStatus(cdp.status);
    };
    app.session.forTarget(id).spawnProcess = exe => {
      calls.push('spawn-' + exe);
      return createChild(++pid);
    };
  }
  app.desktop.launchCli = async () => ({ pid: ++pid });
  app.desktop.stop = async info => { calls.push('stop-' + info.id); return { ok: true }; };
  const port = await app.start();
  const request = async (route, body) => {
    const response = await fetch('http://127.0.0.1:' + port + '/api/' + route,
      body ? { method: 'POST', body: JSON.stringify(body) } : {});
    return response.json();
  };
  assert.equal((await request('launch', { target: 'hub' })).ok, true);
  const first = await request('status');
  const refreshed = await request('refresh-sessions', {});
  assert.deepEqual(refreshed.sessions, first.sessions);
  assert.equal(first.sessions.hub.cdpSockets, 1);
  assert.equal(first.sessions.ide.cdpSockets, 0);
  assert.equal(Boolean(first.targets.cli), process.platform === 'darwin');
  assert.equal(Boolean(first.cliWorkingDirectoryOptions), process.platform === 'darwin');
  assert.equal((await request('config', { customHubPath: 'locked' })).ok, false);
  assert.equal((await request('config', { customIdePath: 'fixture', targetApp: 'ide' })).ok, true);
  assert.equal((await request('config', { cliWorkingDirectory: dataDir })).ok, true);
  assert.equal((await request('config', { port: 7901 })).ok, false);
  assert.equal((await request('config', { enableProxy: false })).ok, false);
  const idleSelection = await request('status');
  assert.equal(idleSelection.activeTarget, 'ide');
  assert.equal(idleSelection.phase, 'idle');
  assert.equal(idleSelection.anyClientRunning, true);
  assert.equal(idleSelection.cdpSockets, 0);
  assert.equal((await request('launch', { target: 'ide' })).ok, true);
  if (specs.cli) {
    assert.equal((await request('launch', { target: 'cli' })).ok, true);
    assert.equal((await request('config', { cliWorkingDirectory: '' })).ok, false);
    assert.equal((await request('config', { enableCliStatusLine: false })).ok, false);
  } else {
    assert.equal((await request('launch', { target: 'cli' })).ok, false);
  }
  const before = await request('status');
  for (const id of ids) assert.equal(before.sessions[id].managed, true);
  const restart = await request('clean-and-launch', { target: 'hub' });
  assert.equal(restart.ok, true);
  assert.notEqual(restart.sessions.hub.pid, before.sessions.hub.pid);
  assert.deepEqual(restart.sessions.ide, before.sessions.ide);
  assert.deepEqual(restart.sessions.cli, before.sessions.cli);
  assert.deepEqual(calls, ['spawn-hub', 'spawn-ide', 'stop-hub', 'spawn-hub']);
  assert.equal((await request('launch', { target: 'unknown' })).ok, false);
  assert.equal((await app.close('finish')).ok, true);
});

test('switching a preference never unlocks another target during launch or account verification', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agpp-guards-'));
  const app = createApplication({ rootDir: path.resolve(__dirname, '..'), dataDir, native: true, testMode: true });
  t.after(async () => {
    await app.close('test');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const ide = app.session.forTarget('ide');
  for (const phase of ['preparing', 'launching', 'cleaning', 'running']) {
    ide.phase = phase;
    await app.configure({ targetApp: 'hub', customHubPath: 'other-' + phase });
    await assert.rejects(app.configure({ customIdePath: 'wrong' }), /IDE/);
    await assert.rejects(app.configure({ enableProxy: false }), /代理/);
  }
  ide.phase = 'idle';
  await app.configure({ customIdePath: 'ok', port: 7897 });
  assert.equal(app.settings.get().customIdePath, 'ok');
});
