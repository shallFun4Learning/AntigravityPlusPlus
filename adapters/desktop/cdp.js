const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const WebSocket = require('ws');
const { disposeSource } = require('./renderer');
const { GUID } = require('./language-service');
const { currentConversationId } = require('../../features/conversation-context');
const {
  BRIDGE_CHECK,
  eligibleResponse,
  localScriptHeaders,
  originOf,
  transformOfficialScript
} = require('./native-i18n');

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const CDP_FALLBACK_SPAN = 10;

function parseCdpPort(value, fallback = 9333) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number <= 65535 ? number : fallback;
}

// The port probe closes before Electron binds. Give concurrent launches
// disjoint ranges, even when the configured base is close to 65535.
function clientCdpPort(target, configured = process.env.EASYAG_CDP_PORT) {
  const base = parseCdpPort(configured);
  if (target !== 'ide') return base;
  return base + CDP_FALLBACK_SPAN * 2 - 1 <= 65535 ? base + CDP_FALLBACK_SPAN : base - CDP_FALLBACK_SPAN;
}

function getJson(url, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 2 * 1024 * 1024) request.destroy(new Error('CDP 响应过大'));
      });
      response.on('end', () => {
        try {
          if (response.statusCode !== 200) throw new Error('CDP 不可用');
          resolve(JSON.parse(body));
        } catch (error) { reject(error); }
      });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(timeoutMs, () => request.destroy(new Error('CDP 连接超时')));
  });
}

function canConnectLocal(port, timeoutMs = 200) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = result => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function canBindLocal(port) {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      probe.close(() => resolve(true));
    });
  });
}

async function describePortOccupier(port) {
  try {
    const version = await getJson(`http://127.0.0.1:${port}/json/version`, 500);
    if (version?.Browser) return String(version.Browser);
  } catch {}
  return '其他本地进程';
}

async function probeCdpPort(port) {
  if (await canConnectLocal(port)) {
    return { free: false, occupier: await describePortOccupier(port) };
  }
  if (!(await canBindLocal(port))) {
    return { free: false, occupier: '其他本地进程' };
  }
  return { free: true, occupier: '' };
}

async function findAvailableCdpPort(basePort = 9333, span = CDP_FALLBACK_SPAN) {
  const start = parseCdpPort(basePort, 9333);
  const maxPort = Math.min(65535, start + Math.max(1, span) - 1);
  let firstOccupier = '';
  for (let port = start; port <= maxPort; port++) {
    const probe = await probeCdpPort(port);
    if (probe.free) {
      return {
        port,
        fallbackFrom: port === start ? null : start,
        occupier: port === start ? '' : firstOccupier,
        exhausted: false
      };
    }
    if (port === start) firstOccupier = probe.occupier;
  }
  return { port: start, fallbackFrom: null, occupier: firstOccupier, exhausted: true, maxPort };
}

function validTarget(target, port) {
  try {
    const socket = new URL(target.webSocketDebuggerUrl);
    const page = new URL(target.url);
    const localPage = ['file:', 'vscode-file:', 'app:'].includes(page.protocol)
      || (['http:', 'https:'].includes(page.protocol) && LOOPBACK.has(page.hostname));
    return target.type === 'page' && localPage && socket.protocol === 'ws:'
      && LOOPBACK.has(socket.hostname) && Number(socket.port) === port;
  } catch { return false; }
}

class CdpConnection {
  constructor(url, onEvent = () => {}) {
    this.url = url;
    this.onEvent = onEvent;
    this.pending = new Map();
    this.sequence = 0;
    this.contexts = new Set();
  }

  async open() {
    this.socket = new WebSocket(this.url, { handshakeTimeout: 3000, maxPayload: 4 * 1024 * 1024 });
    this.socket.on('message', data => {
      try {
        const message = JSON.parse(data.toString());
        if (message.id) {
          const request = this.pending.get(message.id);
          if (!request) return;
          this.pending.delete(message.id);
          clearTimeout(request.timer);
          if (message.error) request.reject(new Error(message.error.message));
          else request.resolve(message.result || {});
        } else this.onEvent(message, this);
      } catch { /* Ignore malformed or unrelated renderer messages. */ }
    });
    this.socket.on('close', () => this.rejectPending());
    this.socket.on('error', () => this.rejectPending());
    await new Promise((resolve, reject) => {
      this.socket.once('open', resolve);
      this.socket.once('error', reject);
      this.socket.once('close', () => reject(new Error('CDP 已断开')));
    });
    return this;
  }

  command(method, params = {}) {
    if (this.socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP 已断开'));
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时: ${method}`));
      }, 3000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }), error => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  rejectPending() {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('CDP 已断开'));
    }
    this.pending.clear();
  }
  close() { this.rejectPending(); this.socket?.terminate(); }
  get connected() { return this.socket?.readyState === WebSocket.OPEN; }
}

class CdpHub {
  constructor({ port, profile, target = 'hub', source, onStatus = () => {}, onMetrics, onStop = () => {}, discover,
    officialResolver } = {}) {
    const resolvedPort = parseCdpPort(port ?? process.env.EASYAG_CDP_PORT, 9333);
    Object.assign(this, { port: resolvedPort, basePort: resolvedPort, profile, target, source, onStatus, onMetrics, onStop, officialResolver });
    this.binding = '__easyagReport_' + randomUUID().replaceAll('-', '');
    this.discover = discover || (() => this.findTargets());
    this.sessions = new Map();
    this.running = false;
    this.pinnedPort = false;
    this.pendingConnections = new Set();
    this.orphanScripts = new Map();
    this.official = { active: false, reload: false, profile: null };
    this.status = {
      cdpPort: resolvedPort, cdpTargets: 0, cdpSockets: 0, injectCount: 0, lastInjectAt: 0,
      cdpError: '', cdpLoopRunning: false, officialI18nState: 'disabled', officialI18nVersion: '',
      officialI18nError: '', officialI18nApplied: false
    };
  }

  prepareOfficial(officialReload = false) {
    const info = typeof this.officialResolver === 'function' ? this.officialResolver() : null;
    this.official = { active: false, reload: Boolean(officialReload), profile: null, info };
    if (!info || info.enabled !== true) {
      Object.assign(this.status, { officialI18nState: 'disabled', officialI18nVersion: '', officialI18nError: '', officialI18nApplied: false });
      return info;
    }
    if (info.state !== 'supported' || !info.profile) {
      Object.assign(this.status, {
        officialI18nState: info.state === 'fallback' ? 'fallback' : 'unsupported',
        officialI18nVersion: info.profile?.version || '', officialI18nError: info.error || '官方模式当前不可用',
        officialI18nApplied: false
      });
      return info;
    }
    Object.assign(this.status, {
      officialI18nState: officialReload ? 'pending' : 'pending',
      officialI18nVersion: info.profile.version, officialI18nError: '', officialI18nApplied: false
    });
    if (officialReload) this.official = { active: true, reload: true, profile: info.profile, info };
    return info;
  }

  async preparePort() {
    const result = await findAvailableCdpPort(this.basePort);
    this.port = result.port;
    this.pinnedPort = !result.exhausted;
    this.status.cdpPort = result.port;
    if (result.exhausted) {
      this.status.cdpError = `CDP 端口 ${result.port}-${result.maxPort} 均被占用，汉化与上下文功能不可用`;
    } else {
      this.status.cdpError = '';
    }
    return result;
  }

  readActivePort() {
    if (!this.profile) return null;
    try {
      const found = Number(fs.readFileSync(path.join(this.profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]);
      return Number.isInteger(found) && found > 0 && found <= 65535 ? found : null;
    } catch {}
    return null;
  }

  async queryTargetsOnPort(port) {
    const targets = await getJson(`http://127.0.0.1:${port}/json/list`);
    if (!Array.isArray(targets)) throw new Error('无效的 CDP 页面列表');
    const filtered = targets.filter(target => {
      if (!validTarget(target, port)) return false;
      const page = new URL(target.url);
      const idePage = ['vscode-file:', 'file:'].includes(page.protocol) && /\/workbench\.html$/.test(page.pathname);
      return this.target === 'ide' ? idePage : !idePage;
    });
    if (filtered.length > 0) return filtered;
    let version = null;
    try { version = await getJson(`http://127.0.0.1:${port}/json/version`, 800); } catch {}
    const browser = String(version?.Browser || '');
    const userAgent = String(version?.['User-Agent'] || '');
    const foreignBrowser = /\bEdg\//i.test(browser) || /\bEdg\//i.test(userAgent)
      || (userAgent && !/\b(?:Antigravity|Electron)\b/i.test(userAgent));
    const externalPages = targets.some(target => target?.type === 'page' && typeof target.url === 'string')
      && targets.filter(target => target?.type === 'page' && typeof target.url === 'string').every(target => {
        try {
          const page = new URL(target.url);
          return ['http:', 'https:'].includes(page.protocol) && !LOOPBACK.has(page.hostname);
        } catch {
          return false;
        }
      });
    if (foreignBrowser || externalPages) {
      const occupier = version?.Browser || `检测到 ${targets.length} 个非 AG 页面`;
      throw new Error(`CDP 端口 ${port} 已被其他程序占用（${occupier}），汉化与上下文功能不可用`);
    }
    return filtered;
  }

  async findTargets() {
    const activePort = this.pinnedPort ? null : this.readActivePort();
    const candidates = activePort && activePort !== this.port ? [activePort, this.port] : [this.port];
    let lastError;
    for (const port of candidates) {
      try {
        const targets = await this.queryTargetsOnPort(port);
        // A stale profile can refer to the other client and yield no matching page.
        if (targets.length || port === this.port) return targets;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  event(message, connection) {
    const params = message.params || {};
    if (message.method === 'Fetch.requestPaused') {
      void this.handleOfficialRequest(connection, params);
    } else if (message.method === 'Runtime.executionContextCreated') {
      if (params.context?.auxData?.isDefault && params.context.auxData.frameId === connection.frame) connection.contexts.add(params.context.id);
    } else if (message.method === 'Runtime.executionContextsCleared') connection.contexts.clear();
    else if (message.method === 'Runtime.executionContextDestroyed') connection.contexts.delete(params.executionContextId);
    else if (message.method === 'Runtime.bindingCalled' && params.name === this.binding
      && connection.contexts.has(params.executionContextId) && this.running && params.payload?.length < 20000) {
      try {
        const event = JSON.parse(params.payload);
        const contextMetrics = event.type === 'context-metrics' && GUID.test(event.conversationId);
        const quotaMetrics = event.type === 'quota-metrics' && event.conversationId === undefined;
        if ((contextMetrics || quotaMetrics) && this.onMetrics
          && typeof event.requestId === 'string' && /^\d{1,10}$/.test(event.requestId)) {
          void this.metrics(connection, params.executionContextId, event);
        }
      } catch { /* The bridge accepts only bounded metric requests. */ }
    }
  }

  async handleOfficialRequest(connection, params) {
    const profile = this.official.active ? this.official.profile : null;
    const requestId = params?.requestId;
    if (!requestId) return;
    let fulfilled = false;
    try {
      const origin = eligibleResponse(params, profile);
      if (!origin) return;
      const headers = localScriptHeaders(params.responseHeaders);
      if (!headers) return;
      const [tree, check] = await Promise.all([
        connection.command('Page.getFrameTree'),
        connection.command('Runtime.evaluate', {
          expression: `${BRIDGE_CHECK} && location.origin === ${JSON.stringify(origin)}`,
          returnByValue: true
        })
      ]);
      const frame = tree?.frameTree?.frame;
      if (frame?.id !== params.frameId || originOf(frame.url) !== origin || check?.result?.value !== true) return;
      const body = await connection.command('Fetch.getResponseBody', { requestId });
      const input = Buffer.from(body.body || '', body.base64Encoded ? 'base64' : 'utf8');
      const changed = transformOfficialScript(input, profile);
      if (!changed) {
        await this.fallbackOfficial(connection, '官方语言服务脚本校验失败，已回退到社区词库');
        return;
      }
      await connection.command('Fetch.fulfillRequest', {
        requestId, responseCode: 200, responseHeaders: headers, body: changed.toString('base64')
      });
      fulfilled = true;
      Object.assign(this.status, { officialI18nState: 'active', officialI18nApplied: true, officialI18nError: '' });
      this.onStatus({ ...this.status });
    } catch (error) {
      await this.fallbackOfficial(connection, error.message || '官方中文包注入失败，已回退到社区词库');
    } finally {
      if (!fulfilled) await connection.command('Fetch.continueRequest', { requestId }).catch(() => {});
    }
  }

  async fallbackOfficial(connection, reason) {
    this.status.officialI18nError = reason;
    this.status.officialI18nState = 'fallback';
    this.status.officialI18nApplied = false;
    this.official.active = false;
    try {
      await this.inject(connection, 'community');
      if (connection.officialFetch) {
        await connection.command('Fetch.disable');
        connection.officialFetch = false;
      }
    } catch { /* Community renderer fallback is best effort and remains fail-closed. */ }
    this.onStatus({ ...this.status });
  }

  async metrics(connection, contextId, event) {
    const contextMetrics = event.type !== 'quota-metrics';
    const channels = connection.metricsChannels ||= {};
    const channel = channels[contextMetrics ? 'context' : 'quota'] ||= {};
    if (channel.busy || Date.now() - (channel.at || 0) < 1200) return;
    channel.busy = true;
    channel.at = Date.now();
    const generation = connection.injectGeneration;
    const conversationId = contextMetrics ? event.conversationId?.toLowerCase() : null;
    try {
      const route = contextMetrics ? `(${currentConversationId.toString()})(window, document, ${JSON.stringify(this.target)})` : 'null';
      const location = await connection.command('Runtime.evaluate', { expression: `({ href: location.href, conversationId: ${route} })`, contextId, returnByValue: true });
      const href = location.result?.value?.href;
      if (!this.running || !connection.contexts.has(contextId) || !validTarget({ type: 'page', url: href,
        webSocketDebuggerUrl: connection.url }, Number(new URL(connection.url).port))) return;
      const page = new URL(href), initial = new URL(connection.pageUrl);
      if (page.origin !== initial.origin || page.protocol !== initial.protocol
        || (contextMetrics && location.result?.value?.conversationId !== conversationId)) return;
      const result = await this.onMetrics(conversationId, {
        forceQuota: event.forceQuota === true,
        quotaOnly: !contextMetrics
      });
      if (!this.running || generation !== connection.injectGeneration || !connection.contexts.has(contextId)) return;
      const payload = JSON.stringify(result);
      if (payload.length > 8192) return;
      const routeCheck = contextMetrics
        ? `(${currentConversationId.toString()})(window, document, ${JSON.stringify(this.target)}) === ${JSON.stringify(conversationId)}`
        : 'true';
      await connection.command('Runtime.evaluate', { contextId,
        expression: `if (location.href === ${JSON.stringify(href)} && ${routeCheck}) window.__easyagContext?.receive(${JSON.stringify(event.requestId)}, ${payload});` });
    } catch { /* Stats are optional; never interrupt localization. */ }
    finally { channel.busy = false; }
  }

  async inject(connection, mode = this.official.active ? 'official' : 'community') {
    if (!this.running) throw new Error('CDP 已停止');
    const source = this.source(this.binding, this.target, mode);
    connection.injectGeneration = (connection.injectGeneration || 0) + 1;
    connection.metricsChannels = {};
    if (connection.script) await connection.command('Page.removeScriptToEvaluateOnNewDocument', { identifier: connection.script });
    connection.script = (await connection.command('Page.addScriptToEvaluateOnNewDocument', { source })).identifier;
    if (!this.running) throw new Error('CDP 已停止');
    const result = await connection.command('Runtime.evaluate', { expression: source });
    if (result.exceptionDetails) throw new Error('AG 页面组件初始化失败');
    this.status.injectCount++;
    this.status.lastInjectAt = Date.now();
  }

  async attach(target) {
    const connection = new CdpConnection(target.webSocketDebuggerUrl, (event, socket) => this.event(event, socket));
    connection.pageUrl = target.url;
    this.pendingConnections.add(connection);
    try {
      await connection.open();
      if (!this.running) throw new Error('CDP 已停止');
      const tree = await connection.command('Page.getFrameTree');
      connection.frame = tree.frameTree?.frame?.id;
      if (!connection.frame) throw new Error('未找到 AG 主页面');
      await connection.command('Runtime.enable');
      await connection.command('Page.enable');
      if (this.official.active) {
        await connection.command('Fetch.enable', {
          patterns: [{ resourceType: 'Script', requestStage: 'Response' }]
        });
        connection.officialFetch = true;
      }
      for (const identifier of this.orphanScripts.get(connection.url) || []) {
        try { await connection.command('Page.removeScriptToEvaluateOnNewDocument', { identifier }); }
        catch { /* A re-created page may already have dropped its former preload. */ }
      }
      this.orphanScripts.delete(connection.url);
      await connection.command('Runtime.addBinding', { name: this.binding });
      await this.inject(connection);
      if (this.official.active && this.official.reload) {
        await connection.command('Page.reload', { ignoreCache: true });
      }
      if (!this.running) throw new Error('CDP 已停止');
      return connection;
    } catch (error) {
      await this.detach(connection);
      throw error;
    } finally { this.pendingConnections.delete(connection); }
  }

  tick() {
    if (!this.running || this.busy) return this.tickPromise || Promise.resolve();
    this.tickPromise = this.runTick();
    return this.tickPromise;
  }

  async runTick() {
    if (!this.running || this.busy) return;
    this.busy = true;
    try {
      const targets = await this.discover();
      if (!this.running) return;
      this.status.cdpTargets = targets.length;
      const active = new Set(targets.map(target => target.webSocketDebuggerUrl));
      for (const [url, connection] of this.sessions) {
        if (!active.has(url) || !connection.connected) {
          await this.detach(connection);
          this.sessions.delete(url);
        }
      }
      for (const target of targets) {
        if (!this.running) break;
        if (!this.sessions.has(target.webSocketDebuggerUrl)) {
          this.sessions.set(target.webSocketDebuggerUrl, await this.attach(target));
        }
      }
      this.status.cdpError = targets.length ? '' : '等待 AG 页面';
    } catch (error) {
      this.status.cdpError = error.message;
    } finally {
      this.busy = false;
      this.status.cdpSockets = [...this.sessions.values()].filter(connection => connection.connected).length;
      this.onStatus({ ...this.status });
    }
  }

  start({ officialReload = false } = {}) {
    if (this.running) return;
    this.prepareOfficial(officialReload);
    this.running = true;
    this.status.cdpLoopRunning = true;
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, 2000);
    this.timer.unref();
  }

  async refresh() {
    for (const connection of this.sessions.values()) {
      try { await this.inject(connection); }
      catch (error) { this.status.cdpError = error.message; connection.close(); }
    }
  }

  async detach(connection) {
    let removed = false;
    try {
      await connection.command('Runtime.evaluate', { expression: disposeSource });
      if (connection.script) await connection.command('Page.removeScriptToEvaluateOnNewDocument', { identifier: connection.script });
      removed = true;
      await connection.command('Runtime.removeBinding', { name: this.binding });
      if (connection.officialFetch) await connection.command('Fetch.disable');
    } catch { /* Renderer exit already releases its document. */ }
    if (!removed && connection.script) {
      const scripts = this.orphanScripts.get(connection.url) || new Set();
      scripts.add(connection.script);
      this.orphanScripts.set(connection.url, scripts);
    }
    connection.close();
  }

  async stop() {
    this.running = false;
    this.pinnedPort = false;
    this.onStop();
    clearInterval(this.timer);
    for (const connection of this.pendingConnections) if (!connection.connected) connection.close();
    await this.tickPromise;
    await Promise.allSettled([...this.sessions.values()].map(connection => this.detach(connection)));
    this.sessions.clear();
    Object.assign(this.status, { cdpTargets: 0, cdpSockets: 0, cdpLoopRunning: false, cdpError: '', officialI18nApplied: false });
    this.onStatus({ ...this.status });
  }
}

module.exports = { CdpConnection, CdpHub, validTarget, getJson, probeCdpPort, findAvailableCdpPort, clientCdpPort };
