const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const WebSocket = require('ws');
const { CdpHub, findAvailableCdpPort, validTarget } = require('../adapters/desktop/cdp');
const { sha256, transformOfficialScript } = require('../adapters/desktop/native-i18n');

test('Target discovery accepts local pages only and checks the debugger endpoint', () => {
  const local = { type: 'page', url: 'http://localhost:4000/chat', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/1' };
  assert.equal(validTarget(local, 9333), true);
  assert.equal(validTarget({ ...local, url: 'https://external.example' }, 9333), false);
  assert.equal(validTarget({ ...local, type: 'iframe' }, 9333), false);
  assert.equal(validTarget({ ...local, webSocketDebuggerUrl: 'ws://external.example:9333/page' }, 9333), false);
  assert.equal(validTarget(local, 4000), false);
});

test('CDP chooses a nearby free port when the requested port is occupied', async t => {
  const blocker = net.createServer();
  blocker.on('connection', socket => socket.destroy());
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  t.after(() => new Promise(resolve => blocker.close(resolve)));
  const basePort = blocker.address().port;
  const result = await findAvailableCdpPort(basePort, 3);
  assert.ok(result.port > basePort);
  assert.equal(result.fallbackFrom, basePort);
  assert.equal(result.exhausted, false);

  const hub = new CdpHub({ port: basePort, source: () => '' });
  const prepared = await hub.preparePort();
  assert.equal(hub.port, prepared.port);
  assert.equal(hub.status.cdpPort, prepared.port);
  assert.ok(prepared.port > basePort);
});

test('CDP attaches, serves context-metrics in main-frame, reconnects and removes owned scripts', async t => {
  const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const calls = [];
  const sampled = [];
  let current;
  let connections = 0;
  const conversationId = '11111111-1111-1111-1111-111111111111';
  const pageUrl = `http://127.0.0.1:${server.address().port}/c/${conversationId}`;
  server.on('connection', socket => {
    current = socket;
    connections++;
    socket.on('message', raw => {
      const request = JSON.parse(raw);
      calls.push(request);
      let result = {};
      if (request.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'main' } } };
      if (request.method === 'Runtime.enable') socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, auxData: { isDefault: true, frameId: 'main' } } } }));
      if (request.method === 'Page.addScriptToEvaluateOnNewDocument') result = { identifier: 'owned-' + connections };
      if (request.method === 'Runtime.evaluate' && request.params.expression.startsWith('({ href:')) result = { result: { value: { href: pageUrl, conversationId } } };
      socket.send(JSON.stringify({ id: request.id, result }));
    });
  });
  const target = { type: 'page', url: pageUrl, webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/page` };
  let discoveryError = false;
  const hub = new CdpHub({
    source: () => 'void 0',
    onMetrics: async id => { sampled.push(id); return { conversationId: id, state: 'live' }; },
    discover: async () => { if (discoveryError) throw new Error('temporary outage'); return [target]; }
  });
  t.after(async () => {
    await hub.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  hub.running = true;
  await hub.tick();
  assert.equal(hub.status.cdpSockets, 1);
  const send = (context, payload) => current.send(JSON.stringify({ method: 'Runtime.bindingCalled', params: { name: hub.binding, executionContextId: context, payload: JSON.stringify(payload) } }));
  send(8, { type: 'context-metrics', requestId: '1', conversationId });
  send(7, { type: 'unknown', requestId: '2', conversationId });
  send(7, { type: 'context-metrics', requestId: '3', conversationId });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(sampled, [conversationId], 'Only valid main-frame context-metrics requests are processed');
  send(7, { type: 'quota-metrics', requestId: '4' });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(sampled, [conversationId, null], 'Quota-only requests can run without a conversation ID');
  discoveryError = true;
  await hub.tick();
  assert.equal(hub.running, true, 'Temporary discovery failure must not end the session');
  discoveryError = false;
  const closed = once(current, 'close');
  current.terminate();
  await closed;
  await new Promise(resolve => setTimeout(resolve, 20));
  await hub.tick();
  assert.equal(connections, 2);
  assert.ok(calls.some(call => call.method === 'Page.removeScriptToEvaluateOnNewDocument' && call.params.identifier === 'owned-1'), 'Reconnect must remove the preload left by a disconnected socket');
  assert.equal(hub.status.cdpSockets, 1);
  await hub.stop();
  assert.equal(hub.status.cdpSockets, 0);
  assert.ok(calls.some(call => call.method === 'Page.removeScriptToEvaluateOnNewDocument' && call.params.identifier === 'owned-2'));
  assert.ok(calls.some(call => call.method === 'Runtime.removeBinding' && call.params.name === hub.binding));
});

test('CDP applies the official locale only to the exact local language script', async t => {
  const initializer = 'x7e({enabled:b7e(U,aa),storageService:aa(),appConfigLocale:window.__APP_CONFIG__?.locale||void 0})';
  const original = Buffer.from('prefix ' + initializer + ' suffix');
  const profile = {
    version: 'fixture', scriptBytes: original.length, scriptSHA256: sha256(original), initializer, functionName: 'x7e'
  };
  const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const pageUrl = 'http://127.0.0.1:4321/chat';
  const scriptUrl = `http://127.0.0.1:4321/main.js?v=${profile.scriptSHA256.slice(0, 8)}`;
  const calls = [];
  let current;
  let fulfilled;
  server.on('connection', socket => {
    current = socket;
    socket.on('message', raw => {
      const request = JSON.parse(raw);
      calls.push(request);
      let result = {};
      if (request.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'main', url: pageUrl } } };
      if (request.method === 'Page.addScriptToEvaluateOnNewDocument') result = { identifier: 'official-fixture' };
      if (request.method === 'Runtime.evaluate') {
        result = request.params.expression.includes('electronNative')
          ? { result: { value: true } } : { result: { value: undefined } };
      }
      if (request.method === 'Fetch.getResponseBody') result = { body: original.toString('base64'), base64Encoded: true };
      if (request.method === 'Fetch.fulfillRequest') {
        fulfilled = Buffer.from(request.params.body, 'base64');
      }
      socket.send(JSON.stringify({ id: request.id, result }));
    });
  });
  const target = { type: 'page', url: pageUrl, webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/page` };
  const hub = new CdpHub({
    source: (binding, targetId, mode) => `window.__mode=${JSON.stringify(mode)};`,
    discover: async () => [target]
  });
  hub.running = true;
  hub.official = { active: true, reload: true, profile };
  t.after(async () => {
    await hub.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  await hub.tick();
  assert.ok(calls.some(call => call.method === 'Fetch.enable'));
  assert.ok(calls.some(call => call.method === 'Page.reload'));
  current.send(JSON.stringify({ method: 'Fetch.requestPaused', params: {
    requestId: 'official-1', frameId: 'main', resourceType: 'Script', responseStatusCode: 200,
    request: { method: 'GET', url: scriptUrl },
    responseHeaders: [{ name: 'Content-Type', value: 'application/javascript' }]
  }}));
  for (let index = 0; index < 30 && !fulfilled; index++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(fulfilled);
  assert.deepEqual(fulfilled, transformOfficialScript(original, profile));
  assert.equal(hub.status.officialI18nApplied, true);
  current.send(JSON.stringify({ method: 'Fetch.requestPaused', params: {
    requestId: 'other-1', frameId: 'main', resourceType: 'Script', responseStatusCode: 200,
    request: { method: 'GET', url: 'http://127.0.0.1:4321/other.js' }, responseHeaders: []
  }}));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(calls.some(call => call.method === 'Fetch.continueRequest' && call.params.requestId === 'other-1'));
});
