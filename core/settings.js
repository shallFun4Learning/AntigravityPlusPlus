const { readJson, writeJson } = require('./storage');

const DEFAULTS = Object.freeze({
  port: 7890,
  enableI18n: true,
  enableContextMonitor: true,
  enableQuotaMonitor: true,
  enableProxy: true,
  accountRiskAcknowledged: false,
  targetApp: 'auto',
  customHubPath: '',
  customIdePath: '',
  customCliPath: '',
  cliWorkingDirectory: '',
  enableCliStatusLine: true
});

function normalizeSettings(input = {}, previous = DEFAULTS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('设置必须是对象');
  const result = { ...DEFAULTS, ...previous };
  if (input.port !== undefined) {
    const port = Number(input.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('代理端口必须是 1–65535 的整数');
    result.port = port;
  }
  for (const key of ['enableI18n', 'enableContextMonitor', 'enableQuotaMonitor', 'enableProxy', 'enableCliStatusLine', 'accountRiskAcknowledged']) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'boolean') throw new Error(`${key} 必须是布尔值`);
      result[key] = input[key];
    }
  }
  if (input.targetApp !== undefined) {
    if (!['auto', 'hub', 'ide', 'cli'].includes(input.targetApp)) throw new Error('启动目标必须是 auto、hub、ide 或 cli');
    result.targetApp = input.targetApp;
  }
  for (const key of ['customHubPath', 'customIdePath', 'customCliPath', 'cliWorkingDirectory']) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'string') throw new Error(`${key} 必须是字符串`);
      result[key] = input[key].trim();
    }
  }
  return result;
}

function createSettings(file) {
  let value;
  try {
    const stored = readJson(file, {});
    value = normalizeSettings(stored);
    // Earlier releases saved one switch for both rings. Only migrate stored settings.
    if (stored.enableQuotaMonitor === undefined) value.enableQuotaMonitor = value.enableContextMonitor;
  } catch { value = { ...DEFAULTS }; }
  return {
    get: () => ({ ...value }),
    update(input) {
      const next = normalizeSettings(input, value);
      writeJson(file, next);
      value = next;
      return this.get();
    }
  };
}

function assertLaunchSettingsMutable(input, previous, phase) {
  if (!['running', 'preparing', 'launching', 'cleaning'].includes(phase)) return;
  if (input.port !== undefined && Number(input.port) !== previous.port) {
    throw new Error('代理端口将在 AG 退出后才能修改');
  }
  if (input.enableProxy !== undefined && input.enableProxy !== previous.enableProxy) {
    throw new Error('代理模式将在 AG 退出后才能修改');
  }
  if (input.targetApp !== undefined && input.targetApp !== previous.targetApp) {
    throw new Error('启动目标将在 AG 退出后才能修改');
  }
  for (const key of ['customCliPath', 'cliWorkingDirectory', 'enableCliStatusLine']) {
    if (input[key] !== undefined && input[key] !== previous[key]) throw new Error('请在客户端退出后修改 CLI 设置');
  }
  if (input.customHubPath !== undefined && input.customHubPath !== previous.customHubPath) {
    throw new Error('桌面版路径将在 AG 退出后才能修改');
  }
  if (input.customIdePath !== undefined && input.customIdePath !== previous.customIdePath) {
    throw new Error('IDE 路径将在 AG 退出后才能修改');
  }
}

module.exports = { DEFAULTS, normalizeSettings, createSettings, assertLaunchSettingsMutable };
