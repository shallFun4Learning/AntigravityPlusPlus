export async function request(route, { body, method = body === undefined ? 'GET' : 'POST', timeoutMs = 20000 } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('请求超时，请检查本地代理或网络连接')), timeoutMs);
  try {
    const response = await fetch(route, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
    const data = await response.json();
    if (!response.ok || data?.ok === false) throw Object.assign(new Error(data?.error || `请求失败 (${response.status})`), { code: data?.code, sessions: data?.sessions, sessionRevision: data?.sessionRevision });
    return data;
  } finally { clearTimeout(timeout); }
}

export const api = {
  status: () => request('/api/status'),
  refreshSessions: () => request('/api/refresh-sessions', { body: {} }),
  setCliWatch: enabled => request('/api/cli/watch', { body: { enabled } }),
  accounts: () => request('/api/accounts'),
  startAccountOAuth: clientKey => request('/api/accounts/oauth/start', { body: clientKey ? { clientKey } : {} }),
  openAccountOAuth: () => request('/api/accounts/oauth/open', { body: {} }),
  cancelAccountOAuth: () => request('/api/accounts/oauth/cancel', { body: {} }),
  completeAccountOAuth: url => request('/api/accounts/oauth/complete', { body: { url }, timeoutMs: 30000 }),
  accountOAuthStatus: () => request('/api/accounts/oauth/status'),
  addAccount: body => request('/api/accounts/add', { body }),
  importCurrentAccount: target => request('/api/accounts/import-current', { body: { target } }),
  switchAccount: body => request('/api/accounts/switch', { body, timeoutMs: 120000 }),
  refreshAccount: accountId => request('/api/accounts/refresh', { body: { accountId } }),
  deleteAccount: accountId => request('/api/accounts/delete', { body: { accountId } }),
  logs: () => request('/api/logs?limit=200'),
  configure: body => request('/api/config', { body }),
  browseExe: target => request('/api/browse-exe', { body: { target } }),
  browseCliPath: folder => request('/api/browse-cli-path', { body: { folder }, timeoutMs: 125000 }),
  setTargetPath: ({ target, path }) => request('/api/set-target-path', { body: { target, path } }),
  launch: target => request('/api/launch', { body: { target }, timeoutMs: target === 'cli' ? 30000 : 20000 }),
  cleanAndLaunch: target => request('/api/clean-and-launch', { body: { target }, timeoutMs: 60000 }),
  checkUpdate: body => request('/api/update', { body: body || {}, method: 'POST', timeoutMs: 60000 }),
  setTheme: theme => request('/api/theme', { body: { theme }, method: 'POST' }),
  hide: () => request('/api/hide', { method: 'POST' })
};
