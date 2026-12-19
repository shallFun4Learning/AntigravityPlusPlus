const { readJson, writeJson } = require('./storage');

const DEFAULTS = Object.freeze({
  port: 7890,
  enableI18n: true,
  // Keep the community dictionary as the default for compatibility. The
  // official mode is opt-in and only applies to supported desktop builds.
  i18nMode: 'community',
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
  if (input.i18nMode !== undefined) {
    if (!['community', 'official'].includes(input.i18nMode)) throw new Error('汉化来源必须是 community 或 official');
    result.i18nMode = input.i18nMode;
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

// targetApp only remembers a selection. Paths and CLI options follow their
// owning session. The shared proxy must remain stable during any launch.
function assertLaunchSettingsMutable(input, previous, phaseFor) {
  const locked = target => ['running', 'preparing', 'launching', 'cleaning'].includes(
    typeof phaseFor === 'function' ? phaseFor(target) : phaseFor
  );
  const changed = key => input[key] !== undefined && input[key] !== previous[key];
  if (['hub', 'ide', 'cli'].some(locked)) {
    if (input.port !== undefined && Number(input.port) !== previous.port) throw new Error('请在所有客户端退出后修改代理端口');
    if (changed('enableProxy')) throw new Error('请在所有客户端退出后修改代理模式');
  }
  if (locked('cli') && ['customCliPath', 'cliWorkingDirectory', 'enableCliStatusLine'].some(changed)) {
    throw new Error('请在 CLI 退出后修改 CLI 设置');
  }
  if (locked('hub') && changed('customHubPath')) throw new Error('请在桌面版退出后修改路径');
  if (locked('hub') && changed('i18nMode')) throw new Error('请在桌面版退出后切换汉化来源');
  if (locked('ide') && changed('customIdePath')) throw new Error('请在 IDE 退出后修改路径');
}

module.exports = { DEFAULTS, normalizeSettings, createSettings, assertLaunchSettingsMutable };
