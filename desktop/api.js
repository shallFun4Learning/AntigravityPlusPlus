const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { isExecutable } = require('../adapters/desktop/discovery');

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp', '.jpg': 'image/jpeg' };
function json(response, value, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function readBody(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > 64 * 1024) throw new Error('请求内容过大');
  }
  return body ? JSON.parse(body) : {};
}

function serveFile(response, base, relative) {
  const target = path.resolve(base, relative);
  if (!target.startsWith(path.resolve(base) + path.sep)) return json(response, { ok: false, error: '无效路径' }, 403);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return json(response, { ok: false, error: '文件不存在' }, 404);
  response.writeHead(200, { 'Content-Type': TYPES[path.extname(target)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  const stream = fs.createReadStream(target);
  stream.on('error', () => response.destroy());
  stream.pipe(response);
}

function createApi(app) {
  const streams = new Map();
  const server = http.createServer(async (request, response) => {
    try {
      const host = request.headers.host || '';
      if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host)) {
        return json(response, { ok: false, error: '无效的本地请求' }, 403);
      }
      const url = new URL(request.url, 'http://127.0.0.1');
      const route = url.pathname;
      const method = request.method;
      const origin = request.headers.origin;
      if (method !== 'GET' && origin && origin !== `http://${host}`) {
        return json(response, { ok: false, error: '不允许跨站修改设置' }, 403);
      }
      if (method === 'GET' && route === '/') return serveFile(response, app.rootDir, 'index.html');
      if (method === 'GET' && (route.startsWith('/ui/') || route.startsWith('/assets/'))) {
        const directory = route.startsWith('/ui/') ? 'ui' : 'assets';
        return serveFile(response, path.join(app.rootDir, directory), decodeURIComponent(route.slice(directory.length + 2)));
      }
      if (method === 'GET' && route === '/api/ping') { response.end('pong'); return; }
      if (method === 'GET' && route === '/api/status') return json(response, app.status());
      if (method === 'POST' && route === '/api/refresh-sessions') {
        await app.session.attachExisting();
        return json(response, app.status());
      }
      if (method === 'POST' && route === '/api/cli/watch') {
        const { enabled } = await readBody(request);
        if (typeof enabled !== 'boolean') return json(response, { ok: false, error: '请指定是否监听 CLI' }, 400);
        const result = app.session.setCliWatch(enabled);
        return json(response, { ...result, sessions: app.session.states(), sessionRevision: app.session.revision }, result.ok ? 200 : 409);
      }
      if (method === 'GET' && route === '/api/accounts') return json(response, app.accountManager.list());
      if (method === 'POST' && route === '/api/accounts/oauth/start') {
        const data = await readBody(request);
        const result = await app.oauthLogin.start(data.clientKey);
        return json(response, result);
      }
      if (method === 'POST' && route === '/api/accounts/oauth/open') {
        const result = await app.oauthLogin.open();
        return json(response, result);
      }
      if (method === 'POST' && route === '/api/accounts/oauth/cancel') {
        const result = await app.oauthLogin.cancel();
        return json(response, result);
      }
      if (method === 'POST' && route === '/api/accounts/oauth/complete') {
        const data = await readBody(request);
        const callbackUrl = data.url || data.callbackUrl || data.link;
        const result = await app.oauthLogin.completeFromCallbackUrl(callbackUrl);
        return json(response, result);
      }
      if (method === 'GET' && route === '/api/accounts/oauth/status') {
        return json(response, app.oauthLogin.status());
      }
      if (method === 'POST' && route === '/api/accounts/add') {
        const data = await readBody(request);
        const account = app.accountManager.add(data);
        return json(response, { ok: true, account, accounts: app.accountManager.list() });
      }
      if (method === 'POST' && route === '/api/accounts/import-current') {
        const data = await readBody(request);
        const result = await app.accountManager.importCurrent(data.target);
        return json(response, { ...result, accounts: app.accountManager.list() });
      }
      if (method === 'POST' && route === '/api/accounts/switch') {
        const data = await readBody(request);
        const accountId = data.accountId || data.id;
        if (typeof accountId !== 'string' || !accountId.trim()) {
          return json(response, { ok: false, error: '缺少账号 ID' }, 400);
        }
        const result = await app.accountManager.switch(accountId, data.target);
        return json(response, { ...result, accounts: app.accountManager.list() });
      }
      if (method === 'POST' && route === '/api/accounts/delete') {
        const data = await readBody(request);
        const accountId = data.accountId || data.id;
        if (typeof accountId !== 'string' || !accountId.trim()) {
          return json(response, { ok: false, error: '缺少账号 ID' }, 400);
        }
        const result = await app.accountManager.remove(accountId);
        return json(response, { ...result, accounts: app.accountManager.list() });
      }
      if (method === 'POST' && route === '/api/accounts/refresh') {
        const data = await readBody(request);
        const accountId = data.accountId || data.id;
        if (typeof accountId !== 'string' || !accountId.trim()) {
          return json(response, { ok: false, error: '缺少账号 ID' }, 400);
        }
        const account = await app.accountManager.refresh(accountId);
        return json(response, { ok: true, account, accounts: app.accountManager.list() });
      }
      if (method === 'GET' && route === '/api/logs') {
        const limit = Number.parseInt(url.searchParams.get('limit') || '100', 10);
        return json(response, app.events.logs(Number.isFinite(limit) ? limit : 100));
      }
      if (method === 'GET' && route === '/api/events') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        response.write(': connected\n\n');
        const send = item => {
          if (response.destroyed) return;
          if (!response.write(`data: ${JSON.stringify(item)}\n\n`)) response.destroy();
        };
        app.events.on('message', send);
        streams.set(response, send);
        response.on('close', () => { app.events.off('message', send); streams.delete(response); });
        return;
      }
      if (method === 'POST' && route === '/api/config') {
        const data = await readBody(request);
        await app.configure(data);
        return json(response, { ok: true, settings: app.settings.get() });
      }
      if (method === 'POST' && route === '/api/browse-cli-path') {
        const { folder } = await readBody(request);
        const selected = await app.host.browseCliPath(folder === true);
        return json(response, { ok: true, path: selected, canceled: !selected });
      }
      if (method === 'POST' && route === '/api/browse-exe') {
        const data = await readBody(request);
        const target = data.target || 'hub';
        if (!['ide', 'hub'].includes(target)) throw new Error('未知的桌面客户端');
        const title = target === 'ide'
          ? '选择 Antigravity IDE 可执行文件 (Antigravity IDE.exe)'
          : '选择 Antigravity 桌面版可执行文件 (Antigravity.exe)';
        const selected = await app.host.browseExecutable?.({ title });
        if (selected) {
          const field = target === 'ide' ? 'customIdePath' : 'customHubPath';
          await app.configure({ [field]: selected });
          return json(response, { ok: true, path: selected, settings: app.settings.get(), status: app.status() });
        }
        return json(response, { ok: true, canceled: true });
      }
      if (method === 'POST' && route === '/api/set-target-path') {
        const data = await readBody(request);
        const target = data.target || 'hub';
        const targetPath = (data.path || '').trim();
        if (!['ide', 'hub', 'cli'].includes(target)) throw new Error('未知的客户端');
        if (target === 'cli' && targetPath && !isExecutable(targetPath)) {
          throw new Error('请填写已安装的 CLI 可执行文件的绝对路径。');
        }
        const field = target === 'cli' ? 'customCliPath' : target === 'ide' ? 'customIdePath' : 'customHubPath';
        if (!targetPath) {
          await app.configure({ [field]: '' });
          return json(response, { ok: true, path: '', settings: app.settings.get(), status: app.status() });
        }
        if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
          return json(response, { ok: false, error: '指定的文件路径不存在，请检查后重试' }, 400);
        }
        await app.configure({ [field]: targetPath });
        return json(response, { ok: true, path: targetPath, settings: app.settings.get(), status: app.status() });
      }
      if (method === 'POST' && (route === '/api/launch' || route === '/api/clean-and-launch')) {
        const { target = app.session.preferred() } = await readBody(request);
        const pending = app.accountManager.switchStatus;
        if (pending?.state === 'working' && pending.target === target) throw new Error('正在切换此客户端的账号，请稍候');
        const result = route === '/api/launch' ? await app.session.launch(target) : await app.session.cleanAndLaunch(target);
        return json(response, { ...result, sessions: app.session.states(), sessionRevision: app.session.revision }, result.ok ? 200 : 409);
      }
      if (method === 'POST' && route === '/api/update') {
        const data = await readBody(request);
        const result = await app.updater.checkAndApply({ manifestUrl: data.manifestUrl });
        return json(response, result);
      }
      if (method === 'POST' && route === '/api/theme') {
        const data = await readBody(request);
        if (data.theme === 'light' || data.theme === 'dark') app.host.setTheme?.(data.theme);
        return json(response, { ok: true });
      }
      if (method === 'POST' && route === '/api/hide') { app.host.hide(); return json(response, { ok: true }); }
      if (method === 'POST' && route === '/api/quit') {
        json(response, { ok: true });
        void app.close('收到退出请求');
        return;
      }
      return json(response, { ok: false, error: 'not found', url: request.url }, 404);
    } catch (error) {
      app.events.log('SYSTEM', error.message, 'tag-warn');
      if (!response.headersSent) json(response, { ok: false, error: error.message }, 400);
      else response.end();
    }
  });
  return {
    server,
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); });
      });
    },
    close() {
      for (const [response, send] of streams) {
        app.events.off('message', send);
        response.end();
      }
      streams.clear();
      server.close();
      server.closeIdleConnections();
    }
  };
}

module.exports = { createApi, readBody };
