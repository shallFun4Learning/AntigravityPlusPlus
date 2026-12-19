import { api } from './api.js';
import { accountDisplayName, clearActivity, createAccountPanel, openView, recordActivity, showNotice } from './workspace.js';

const element = id => document.getElementById(id);
const consoleBox = element('consoleBox');
let settingsQueue = Promise.resolve();
let refreshSequence = 0;
let refreshing = false;
let stream;
let pollTimer;
const pendingActions = new Map();
let cleanupPending = false;
let viewedTarget = 'hub';
let userSelectedTarget = false;
let restartTarget = null;
let sessionRevision = -1;
let dictEntries = 0;
const enhancementControls = { enableI18n: 'i18nToggle', enableContextMonitor: 'contextMonitorToggle', enableQuotaMonitor: 'quotaMonitorToggle' };
const enhancements = { enableI18n: true, enableContextMonitor: true, enableQuotaMonitor: true, enableCliStatusLine: true };
const pendingEnhancements = new Map();
let i18nMode = 'community';
let officialI18n = { state: 'disabled', version: '', error: '', applied: false };
let pendingI18nMode = null;
let currentTargets = {};
let sessionStates = {};
let cliWorkingDirectoryOptions = null;
let cliWatchPending = false;
let accountState = { accounts: [], currentByTarget: { hub: null, ide: null, cli: null } };
let accountOAuthPollTimer = null;
let accountOAuthPollInFlight = false;
let accountOAuthAttempt = 0;
let accountConfirmResolver = null;
let accountRiskAcknowledged = false;
let accountRiskResolver = null;
let accountRiskSaving = false;
let accountRiskReturnFocus = null;
let switchPending = false;
let switchProgress = null;
let portDraft = false;
let directoryDraft = false;
let directoryPickerOpen = false;
let directorySave = null;
let savedPort = 7890;
let modalOpener = null;
let importPending = false;
const logKeys = new Set();
const accountPanel = createAccountPanel({
  onSwitch: id => runAccountAction(() => switchAccount(id)),
  onRefresh: id => runAccountAction(() => refreshAccount(id)),
  onDelete: id => runAccountAction(() => deleteAccount(id))
});

// Suppress the embedded browser's default menu in the launcher.
document.addEventListener('contextmenu', event => event.preventDefault());

function appendLog(category, message, cls = '', at) {
  const key = at && `${at}|${category}|${message}`;
  if (key && logKeys.has(key)) return;
  if (key) {
    logKeys.add(key);
    if (logKeys.size > 500) logKeys.delete(logKeys.values().next().value);
  }
  const line = document.createElement('div');
  line.className = 'log-line';
  if (/^tag-[a-z-]+$/.test(cls)) line.classList.add(cls);
  const time = new Date(at || Date.now()).toLocaleTimeString('zh-CN', { hour12: false });
  line.textContent = `[${time}] [${category || 'SYSTEM'}] ${message || ''}`;
  consoleBox.appendChild(line);
  while (consoleBox.children.length > 300) consoleBox.firstElementChild.remove();
  consoleBox.scrollTop = consoleBox.scrollHeight;
  recordActivity(time, category || 'SYSTEM', message || '');
}

function report(error) {
  const message = error.message || String(error);
  showNotice(message, 'error');
  appendLog('SYSTEM', message, 'tag-alert');
}

function switching() { return switchPending || switchProgress?.state === 'working'; }

function updateProxyUi(enabled) {
  const row = element('proxyPortRow');
  const badge = element('patchStatusBadge');
  const busyOrRunning = proxyLocked();
  if (row) row.classList.toggle('disabled', !enabled);
  document.querySelectorAll('[data-port], #customPortBtn').forEach(control => {
    control.disabled = !enabled || busyOrRunning;
  });
  if (element('proxyPortInput')) {
    element('proxyPortInput').disabled = !enabled || busyOrRunning;
  }
  if (badge) {
    badge.textContent = sessionStates[viewedTarget]?.watchOnly ? '外部 CLI 沿用启动方的代理'
      : enabled ? (viewedTarget === 'cli' ? '仅用于本次 CLI 会话' : '仅用于 Antigravity 进程')
      : viewedTarget === 'cli' ? '不注入代理' : '直连模式';
  }
  updatePortSelection();
}

function isValidPort(value) {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535;
}

function validatePortInput(showError = false) {
  const input = element('proxyPortInput');
  const row = document.querySelector('.port-input-row');
  const error = element('portInputError');
  if (!input) return false;
  const value = input.value.trim();
  const valid = isValidPort(value);
  const visible = !valid && (showError || value.length > 0);
  const message = !value
    ? '请输入 1–65535 的端口'
    : '端口必须是 1–65535 的整数';
  if (row) row.classList.toggle('invalid', visible);
  if (error) error.textContent = visible ? message : '';
  input.setAttribute('aria-invalid', String(visible));
  return valid;
}

function updatePortSelection() {
  const input = element('proxyPortInput');
  if (!input) return;
  const value = input.value.trim();
  const valid = isValidPort(value);
  let selectedControl = null;

  document.querySelectorAll('[data-port]').forEach(control => {
    const selected = Boolean(value) && control.dataset.port === value;
    control.classList.toggle('active', selected);
    control.setAttribute('aria-pressed', String(selected));
    if (selected) selectedControl = control;
  });

  const state = element('portCurrentState');
  const hint = element('portSelectionHint');
  const selectedName = selectedControl?.dataset.name;
  element('customPortBtn').classList.toggle('active', valid && !selectedControl);
  if (state) {
    state.classList.toggle('custom', !selectedControl);
    state.classList.toggle('invalid', Boolean(value) && !valid);
    state.textContent = selectedControl
      ? `已选择 ${value}`
      : valid ? `自定义 ${value}` : '待输入有效端口';
  }
  if (hint) {
    if (proxyLocked()) hint.textContent = '使用启动器代理设置的客户端退出后可修改。';
    else if (sessionStates[viewedTarget]?.watchOnly) hint.textContent = '此设置仅影响下次从 Antigravity++ 启动的客户端。';
    else if (!element('proxyToggle').checked) hint.textContent = viewedTarget === 'cli' ? '本次 CLI 启动会清除继承的代理变量。' : '直连模式已开启。';
    else if (selectedName) hint.textContent = `${selectedName} 常用端口 · 也可输入自定义端口`;
    else hint.textContent = valid ? '自定义端口' : '请输入 1–65535 的整数';
  }
}

function targetLabel(target) { return ({ hub: '桌面版', ide: 'IDE 版', cli: 'CLI 版' })[target] || '客户端'; }
function clientName(target = viewedTarget) { return currentTargets[target]?.name || ({ hub: 'Antigravity', ide: 'Antigravity IDE', cli: 'Antigravity CLI' })[target] || 'Antigravity'; }
function phaseFor(target = viewedTarget) {
  return pendingActions.get(target) || sessionStates[target]?.phase || 'idle';
}
function switchingTarget(target = viewedTarget) {
  return switching() && switchProgress?.target === target;
}
function sessionInUse(target = viewedTarget) {
  return switchingTarget(target) || (!sessionStates[target]?.watchOnly
    && ['running', 'preparing', 'launching', 'cleaning'].includes(phaseFor(target)));
}
function proxyLocked() { return ['hub', 'ide', 'cli'].some(sessionInUse); }
function targetMissing() { return currentTargets[viewedTarget]?.exists === false; }
function switchBlockedReason() {
  if (viewedTarget === 'cli' && (cliWatchPending || sessionStates.cli?.watchOnly)) return '仅接管期间不切换外部 CLI 的账号。';
  if (viewedTarget === 'cli' && (element('cliDirectoryError').textContent || unavailableDirectory())) return '请先在工作台修正 CLI 工作目录。';
  if (targetMissing()) return `未检测到${targetLabel(viewedTarget)}，请先安装或设置路径。`;
  if (['preparing', 'launching', 'cleaning'].includes(phaseFor())) return '请等待客户端操作完成。';
  return '';
}

function applicableEnhancements() {
  return viewedTarget === 'cli' ? [] : Object.keys(enhancementControls).filter(key => key !== 'enableI18n' || viewedTarget !== 'ide');
}
function updateEnhancementMonitorUi() {
  const keys = applicableEnhancements();
  for (const [key, id] of Object.entries(enhancementControls)) {
    const available = keys.includes(key);
    element(id).checked = available && enhancements[key];
    element(id).disabled = !available;
  }
  const master = element('enhancementMonitorToggle');
  const count = keys.filter(key => enhancements[key]).length;
  master.checked = count === keys.length;
  master.indeterminate = count > 0 && !master.checked;
  master.disabled = keys.length === 0;
  master.title = `已开启 ${count} / ${keys.length} 项增强功能`;
  element('contextPreview').hidden = !enhancements.enableContextMonitor;
  element('quotaPreview').hidden = !enhancements.enableQuotaMonitor;
  element('emptyPreview').hidden = enhancements.enableContextMonitor || enhancements.enableQuotaMonitor;
  element('dictCountBadge').textContent = viewedTarget === 'ide' || viewedTarget === 'cli' ? '仅适用于桌面版' : `${dictEntries} 个词条`;
  const modeSelect = element('i18nModeSelect');
  const modeHint = element('i18nModeHint');
  if (modeSelect) {
    modeSelect.value = i18nMode;
    modeSelect.disabled = viewedTarget !== 'hub' || sessionInUse('hub') || pendingI18nMode !== null;
  }
  if (modeHint) {
    modeHint.classList.toggle('unavailable', ['fallback', 'unsupported'].includes(officialI18n.state));
    let message = viewedTarget !== 'hub'
      ? '官方内置中文包仅适用于桌面版，IDE 版继续使用现有词库设置。'
      : i18nMode === 'community'
        ? '默认使用第三方词库，兼容旧版本，也可在不喜欢官方翻译时继续使用。'
        : !enhancements.enableI18n
          ? '界面汉化已关闭，开启后才会使用选中的来源。'
          : officialI18n.state === 'active' && officialI18n.applied
            ? `已启用官方内置中文包${officialI18n.version ? `（Antigravity ${officialI18n.version}）` : ''}。`
            : officialI18n.state === 'fallback'
              ? `${officialI18n.error || '当前版本暂未适配'}，已自动回退到社区词库。`
              : officialI18n.state === 'unsupported'
                ? `${officialI18n.error || '官方模式当前不可用'}，将使用社区词库。`
                : '已选择官方内置中文包，将在下次从 Antigravity++ 启动桌面版时应用。';
    if (modeHint.textContent !== message) modeHint.textContent = message;
  }
  const cli = viewedTarget === 'cli';
  element('enhanceCard').hidden = cli;
  element('cliSettingsCard').hidden = !cli;
  const cliToggle = element('cliStatusLineToggle');
  const cliDir = element('cliWorkingDirectoryInput');
  const cliClear = element('cliDirectoryClear');
  const locked = sessionInUse('cli') || directoryPickerOpen;
  cliToggle.disabled = locked;
  cliDir.disabled = locked;
  cliClear.hidden = !cliDir.value;
  cliClear.disabled = locked;
  element('cliDirectoryBrowse').disabled = locked;
  cliToggle.checked = enhancements.enableCliStatusLine;
  element('cliPreview').hidden = !enhancements.enableCliStatusLine;
  element('cliOff').hidden = enhancements.enableCliStatusLine;
  element('ringGuide').hidden = cli;
  element('cliGuide').hidden = !cli;
  renderCliDirectoryHint();
}

function renderPhase() {
  const next = phaseFor();
  document.body.dataset.uiState = next;
  const busy = ['preparing', 'launching', 'cleaning'].includes(next);
  const button = element('launchBtn');
  const takeover = element('takeoverBtn');
  const cli = viewedTarget === 'cli';
  const watchOnly = cli && Boolean(sessionStates.cli?.watchOnly);
  button.hidden = watchOnly;
  button.disabled = busy || switchingTarget() || watchOnly || (cli && (directoryPickerOpen || cliWatchPending));
  button.title = next === 'running' && !watchOnly ? '确认后只重启' + targetLabel(viewedTarget) : '';
  button.classList.toggle('busy', busy);
  element('proxyToggle').disabled = proxyLocked();
  element('editTargetPath').disabled = sessionInUse();
  element('accountAddBtn').disabled = switching();
  element('accountImportBtn').disabled = switching() || importPending || targetMissing() || busy
    || watchOnly || (cli && cliWatchPending);
  const proxyEnabled = element('proxyToggle').checked;
  updateProxyUi(proxyEnabled);
  updateEnhancementMonitorUi();
  renderTargetsUi();
  takeover.hidden = !cli;
  takeover.disabled = !cli || cliWatchPending || (!watchOnly && (sessionInUse('cli') || importPending));
  takeover.setAttribute('aria-pressed', String(watchOnly));
  takeover.title = watchOnly ? '停止监听，外部 CLI 将继续运行' : '等待并自动监测外部启动的 CLI，不打开终端';
  element('takeoverText').textContent = watchOnly ? (next === 'waiting' ? '停止等待' : '停止监听') : '仅接管';
  let icon = '▷', text = `启动 ${clientName()}`;
  if (switchingTarget()) {
    icon = '◌'; text = '正在切换账号…';
  } else if (targetMissing() && !sessionInUse()) {
    icon = '+'; text = '配置启动路径';
  } else if (busy) {
    icon = '◌';
    text = { preparing: proxyEnabled ? '正在准备代理环境…' : '正在准备启动环境…', launching: `正在启动 ${clientName()}…`, cleaning: '正在清理并重新启动…' }[next];
  } else if (next === 'running' && !watchOnly) {
    icon = '↻'; text = sessionStates[viewedTarget]?.managed === false ? '重启并接管' : `重启 ${clientName()}`;
  } else if (next === 'error') {
    icon = '↻'; text = '启动失败，点击重试';
  }
  element('launchIcon').textContent = icon;
  element('launchText').textContent = text;
}

function showModalError(msg) {
  const tip = element('pathEditTip');
  const txt = element('pathErrorText') || element('pathTipText');
  if (tip) {
    tip.style.display = 'flex';
  }
  if (txt) txt.textContent = msg || '指定的文件路径不存在';
}

function showPathModal(visible, customTitle, customDesc) {
  const modal = element('pathModal');
  if (!modal) return;
  if (visible && modal.style.display === 'flex') return;
  if (!visible && modal.style.display === 'none') return;
  if (visible) modalOpener = document.activeElement;
  modal.style.display = visible ? 'flex' : 'none';
  if (visible) {
    const titleEl = element('modalTargetTitle');
    const descEl = element('pathTipText');
    const input = element('customPathInput');
    const resetBtn = element('resetPathBtn');
    const errorTip = element('pathEditTip');
    const browseBtn = element('browseExeBtn');
    const activeObj = currentTargets[viewedTarget] || {};

    if (titleEl) titleEl.textContent = customTitle || `未找到 ${clientName()}`;
    if (descEl) descEl.textContent = customDesc || (viewedTarget === 'cli'
      ? '请选择已安装的官方 CLI 可执行文件，或填写指向它的 agy 绝对路径。'
      : `请选择或输入 ${clientName()} 的安装路径。`);
    if (input) {
      input.value = activeObj.appExe || '';
      input.focus();
    }
    if (resetBtn) resetBtn.style.display = activeObj.isCustom ? 'inline-flex' : 'none';
    if (browseBtn) browseBtn.textContent = viewedTarget === 'cli' ? '选择 CLI' : '浏览';
    if (errorTip) errorTip.style.display = 'none';
  } else modalOpener?.focus();
}

function takeoverStatus(id) {
  const phase = phaseFor(id);
  if (switchingTarget(id)) return ['busy', '切号中'];
  if (sessionStates[id]?.watchOnly) {
    if (sessionStates[id].watchError) return ['waiting', '检测重试中'];
    return phase === 'running' ? ['managed', '已接管'] : ['waiting', '等待接管'];
  }
  if (phase === 'running') {
    return sessionStates[id]?.managed === false ? ['waiting', '待接管'] : ['managed', '已接管'];
  }
  if (phase === 'cleaning') return ['busy', '重启中'];
  if (phase === 'launching' || phase === 'preparing') return ['busy', '启动中'];
  if (currentTargets[id]?.exists === false) return ['missing', '未检测到'];
  if (phase === 'error') return ['error', '操作失败'];
  return ['idle', '未接管'];
}

function renderTargetsUi() {
  for (const button of document.querySelectorAll('[data-target]')) {
    const target = button.dataset.target;
    button.hidden = target === 'cli' && !currentTargets.cli;
    button.setAttribute('aria-pressed', String(target === viewedTarget));
    const [kind, label] = takeoverStatus(target);
    const stateNode = button.querySelector('small');
    if (stateNode.textContent !== label) stateNode.textContent = label;
    button.dataset.takeover = kind;
    button.title = targetLabel(target) + ' · ' + label;
  }
  const [kind, label] = takeoverStatus(viewedTarget);
  const state = sessionStates[viewedTarget] || {};
  const notice = element('targetNotice');
  notice.hidden = state.watchOnly ? !state.watchError : !['missing', 'waiting'].includes(kind);
  notice.dataset.missing = String(kind === 'missing');
  if (!notice.hidden) {
    const title = state.watchOnly ? 'CLI 检测重试中' : kind === 'missing' ? '未检测到 ' + clientName() : clientName() + ' 正在运行';
    const hint = state.watchError || (kind === 'missing' ? '若已安装到其他位置，请配置启动路径。'
      : '增强尚未连接。如需接管并应用代理设置，请保存工作后单独重启此版本。');
    if (element('targetNoticeTitle').textContent !== title) element('targetNoticeTitle').textContent = title;
    if (element('targetNoticeText').textContent !== hint) element('targetNoticeText').textContent = hint;
  }
  element('targetPathText').textContent = currentTargets[viewedTarget]?.appExe || '尚未检测到客户端路径。';
  const badge = element('clientStatusBadge');
  badge.classList.toggle('active', kind === 'managed');
  let detail = label;
  if (kind === 'managed' && viewedTarget !== 'cli') {
    detail += state.cdpSockets ? ' · 增强已连接'
      : state.cdpLoopRunning === false && state.cdpError ? ' · 增强不可用' : ' · 等待增强连接';
  } else if (viewedTarget === 'cli' && state.watchOnly) {
    if (state.clientRunning) detail += ' · 仅监测';
  }
  if (badge.querySelector('span').textContent !== detail) badge.querySelector('span').textContent = detail;
  badge.title = state.cdpError || targetLabel(viewedTarget) + ' · ' + detail;
}

function selectedDirectory() {
  const value = element('cliWorkingDirectoryInput').value.trim();
  return value.replace(/\/+$/, '') || (value ? '/' : '');
}

function unavailableDirectory() {
  const selected = selectedDirectory();
  return !directoryDraft && Object.values(cliWorkingDirectoryOptions || {}).some(item => item.path === selected && !item.accessible);
}

function renderCliDirectoryHint() {
  if (!currentTargets.cli) return;
  const input = element('cliWorkingDirectoryInput');
  const selected = selectedDirectory();
  const hint = element('cliDirectoryHint');
  const origin = element('cliInstallHint');
  origin.textContent = {
    system: '已从系统路径找到 CLI',
    t3: '已从 T3 Code 安装目录找到 CLI',
    custom: '已从指定路径找到 CLI'
  }[currentTargets.cli.installSource] || '';
  origin.title = currentTargets.cli.appExe || '';
  const locked = sessionInUse('cli') || directoryPickerOpen;
  for (const row of document.querySelectorAll('[data-directory]')) {
    const item = cliWorkingDirectoryOptions?.[row.dataset.directory];
    const active = Boolean(item?.accessible && selected === item.path && !directoryDraft);
    row.dataset.found = Boolean(item?.accessible);
    const home = cliWorkingDirectoryOptions?.system?.path;
    const displayPath = home && item?.path.startsWith(home + '/') ? '~' + item.path.slice(home.length) : item?.path;
    row.querySelector('code').textContent = displayPath || '';
    row.querySelector('code').title = item?.path || '';
    row.querySelector('small').textContent = !item ? '检测中' : item.accessible ? '已检测到' : '未检测到或不可用';
    const button = row.querySelector('button');
    button.hidden = !item?.accessible;
    button.disabled = locked || active;
    button.textContent = active ? '已选用' : '使用';
  }
  const unavailable = unavailableDirectory();
  hint.classList.toggle('unavailable', unavailable);
  const message = unavailable ? '所选工作目录已不可用，请重新选择或清空。'
    : input.getAttribute('aria-invalid') === 'true' ? '目录未保存，请修改后重试。'
      : directoryDraft ? '正在检查工作目录…'
        : selected ? '启动时使用上方指定的工作目录。' : '留空时使用 Antigravity++ 专用目录。';
  if (hint.textContent !== message) hint.textContent = message;
}

function renderAccounts(nextState = accountState) {
  accountState = {
    accounts: Array.isArray(nextState?.accounts) ? nextState.accounts : [],
    currentByTarget: {
      hub: nextState?.currentByTarget?.hub || null,
      ide: nextState?.currentByTarget?.ide || null,
      cli: nextState?.currentByTarget?.cli || null
    }
  };
  accountPanel.render({
    ...accountState, target: viewedTarget, progress: switchProgress, locked: switching(), switchBlockedReason: switchBlockedReason(),
    externalCli: sessionStates[viewedTarget]?.watchOnly ? sessionStates[viewedTarget] : null
  });
}

function renderStatus(status) {
  if (status.accountRiskAcknowledged === true) accountRiskAcknowledged = true;
  if (status.accountSwitch && status.accountSwitch.revision > (switchProgress?.revision || 0)) {
    switchProgress = status.accountSwitch;
  }
  if (!userSelectedTarget && status.activeTarget && status.targets) viewedTarget = status.activeTarget;
  if (status.targets) {
    currentTargets = status.targets;
    if (!currentTargets.cli && viewedTarget === 'cli') viewedTarget = 'hub';
  }
  if (status.sessions && (status.sessionRevision ?? 0) >= sessionRevision) {
    sessionStates = status.sessions;
    sessionRevision = status.sessionRevision ?? 0;
  }
  if (status.cliWorkingDirectoryOptions) cliWorkingDirectoryOptions = status.cliWorkingDirectoryOptions;
  if (status.dictEntries !== undefined) dictEntries = status.dictEntries;
  if (status.i18nMode && pendingI18nMode === null) i18nMode = status.i18nMode;
  if (status.officialI18n) officialI18n = { ...officialI18n, ...status.officialI18n };
  if (status.oauth && element('accountForm')?.style.display !== 'none') {
    renderAccountOAuthStatus(status.oauth);
  }
  if (status.enableProxy !== undefined && element('proxyToggle')) {
    element('proxyToggle').checked = status.enableProxy;
    updateProxyUi(status.enableProxy);
  }
  if (status.cliWorkingDirectory !== undefined && !directoryDraft && !directorySave
    && document.activeElement !== element('cliWorkingDirectoryInput')) {
    element('cliWorkingDirectoryInput').value = status.cliWorkingDirectory || '';
  }
  if (Number.isInteger(status.port) && !portDraft) {
    savedPort = status.port;
    element('proxyPortInput').value = String(savedPort);
    updatePortSelection();
  }
  for (const key of Object.keys(enhancements)) {
    if (status[key] !== undefined && !pendingEnhancements.has(key)) enhancements[key] = status[key];
  }
  renderPhase();
  renderAccounts(status.accounts || accountState);
  if (status.version) {
    const versionNode = element('versionBadge');
    if (versionNode) {
      versionNode.textContent = `v${status.version}`;
    }
  }
}

function stopAccountOAuthPolling() {
  if (accountOAuthPollTimer) {
    clearInterval(accountOAuthPollTimer);
    accountOAuthPollTimer = null;
  }
  accountOAuthPollInFlight = false;
}

function setAccountOAuthStatus(message, kind = '') {
  const node = element('accountOauthStatus');
  if (!node) return;
  node.textContent = message || '';
  node.className = `account-oauth-status${kind ? ` ${kind}` : ''}`;
}

function renderAccountOAuthStatus(status = {}) {
  const input = element('accountLoginUrlInput');
  const openButton = element('accountOpenLink');
  const copyButton = element('accountCopyLink');
  const callbackInput = element('accountCallbackUrlInput');
  const callbackButton = element('accountCallbackFill');
  if (input && status.url) input.value = status.url;
  const state = status.state || 'idle';
  const active = ['waiting', 'opened', 'exchanging'].includes(state);
  if (openButton) openButton.disabled = !input?.value || state === 'exchanging';
  if (copyButton) copyButton.disabled = !input?.value;
  if (callbackButton) callbackButton.disabled = !callbackInput?.value.trim() || state === 'exchanging';

  const messages = {
    waiting: '登录链接已生成，点击“打开链接”完成登录。',
    opened: '登录页面已打开，完成授权后会自动保存账号。',
    exchanging: '登录成功，正在保存账号…',
    completed: status.message || '账号已保存。',
    cancelled: '登录已取消。',
    error: status.error || status.message || '登录失败，请重新生成链接。'
  };
  const kind = state === 'completed' ? 'success' : state === 'error' ? 'error' : '';
  setAccountOAuthStatus(messages[state] || '正在准备登录链接…', kind);
  return { state, active };
}

async function pollAccountOAuth(attempt) {
  if (accountOAuthPollInFlight || attempt !== accountOAuthAttempt) return;
  accountOAuthPollInFlight = true;
  try {
    const status = await api.accountOAuthStatus();
    if (attempt !== accountOAuthAttempt) return;
    const { state, active } = renderAccountOAuthStatus(status);
    if (state === 'completed') {
      stopAccountOAuthPolling();
      const accounts = await api.accounts();
      if (attempt !== accountOAuthAttempt) return;
      if (status.account?.id) accountPanel.select(status.account.id);
      renderAccounts(accounts);
      if (status.account?.email) {
        showNotice(`已添加 ${status.account.email}`);
        appendLog('ACCOUNT', `已自动保存网页登录账号 ${status.account.email}`, 'tag-proxy');
      }
      window.setTimeout(() => {
        if (attempt === accountOAuthAttempt && element('accountForm')?.style.display !== 'none') {
          showAccountForm(false);
        }
      }, 900);
    } else if (!active && state === 'error') {
      stopAccountOAuthPolling();
    }
  } catch (error) {
    if (attempt === accountOAuthAttempt) {
      stopAccountOAuthPolling();
      setAccountOAuthStatus(error.message, 'error');
    }
  } finally {
    accountOAuthPollInFlight = false;
  }
}

async function startAccountOAuth() {
  const attempt = ++accountOAuthAttempt;
  const input = element('accountLoginUrlInput');
  const openButton = element('accountOpenLink');
  const copyButton = element('accountCopyLink');
  if (input) {
    input.value = '';
    input.placeholder = '正在生成登录链接…';
  }
  if (openButton) openButton.disabled = true;
  if (copyButton) copyButton.disabled = true;
  setAccountOAuthStatus('正在准备登录链接…');
  stopAccountOAuthPolling();
  try {
    const result = await api.startAccountOAuth();
    if (attempt !== accountOAuthAttempt || element('accountForm')?.style.display === 'none') {
      await api.cancelAccountOAuth().catch(() => {});
      return;
    }
    if (input) {
      input.value = result.url || '';
      input.placeholder = '登录链接暂不可用';
    }
    renderAccountOAuthStatus(result);
    accountOAuthPollTimer = setInterval(() => { void pollAccountOAuth(attempt); }, 800);
    void pollAccountOAuth(attempt);
  } catch (error) {
    if (attempt === accountOAuthAttempt) {
      stopAccountOAuthPolling();
      setAccountOAuthStatus(error.message, 'error');
      report(error);
    }
  }
}

async function openAccountOAuth() {
  const button = element('accountOpenLink');
  if (button?.disabled) return;
  button.disabled = true;
  try {
    const result = await api.openAccountOAuth();
    renderAccountOAuthStatus(result);
  } catch (error) {
    setAccountOAuthStatus(error.message, 'error');
    report(error);
  } finally {
    if (element('accountForm')?.style.display !== 'none') {
      button.disabled = !element('accountLoginUrlInput')?.value;
    }
  }
}

async function copyAccountOAuth() {
  const input = element('accountLoginUrlInput');
  const url = input?.value?.trim();
  if (!url) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
    } else {
      input.focus();
      input.select();
      if (!document.execCommand('copy')) throw new Error('当前环境不支持复制');
      input.setSelectionRange(0, 0);
    }
    setAccountOAuthStatus('登录链接已复制，可以粘贴到浏览器中打开。', 'success');
  } catch (error) {
    setAccountOAuthStatus('复制失败，请选中链接后手动复制。', 'error');
    report(error);
  }
}

async function completeAccountOAuthFromUrl() {
  const input = element('accountCallbackUrlInput');
  const button = element('accountCallbackFill');
  const callbackUrl = input?.value?.trim();
  if (!callbackUrl || button?.disabled) return;
  const attempt = ++accountOAuthAttempt;
  stopAccountOAuthPolling();
  if (button) button.disabled = true;
  setAccountOAuthStatus('正在使用回填链接保存账号…');
  try {
    const result = await api.completeAccountOAuth(callbackUrl);
    if (attempt !== accountOAuthAttempt) return;
    renderAccountOAuthStatus(result);
    if (result.state === 'completed') {
      if (result.account?.id) accountPanel.select(result.account.id);
      renderAccounts(await api.accounts());
      if (result.account?.email) {
        showNotice(`已添加 ${result.account.email}`);
        appendLog('ACCOUNT', `已通过回填链接保存网页登录账号 ${result.account.email}`, 'tag-proxy');
      }
      window.setTimeout(() => {
        if (attempt === accountOAuthAttempt && element('accountForm')?.style.display !== 'none') {
          showAccountForm(false);
        }
      }, 900);
    }
  } catch (error) {
    if (attempt === accountOAuthAttempt) {
      setAccountOAuthStatus(error.message, 'error');
      report(error);
    }
  } finally {
    if (attempt === accountOAuthAttempt && element('accountForm')?.style.display !== 'none') {
      const state = element('accountOauthStatus')?.classList.contains('error') ? 'error' : '';
      if (button) button.disabled = !input?.value.trim() || state === 'exchanging';
    }
  }
}

function cancelAccountOAuth() {
  stopAccountOAuthPolling();
  ++accountOAuthAttempt;
  void api.cancelAccountOAuth().catch(() => {});
}

function showAccountForm(visible) {
  const form = element('accountForm');
  if (!form) return;
  if (!visible) {
    if (form.style.display === 'none') return;
    cancelAccountOAuth();
    form.style.display = 'none';
    element('formBackdrop').style.display = 'none';
    clearAccountForm();
    element('accountLoginUrlInput').value = '';
    modalOpener?.focus();
    return;
  }
  modalOpener = document.activeElement;
  element('formBackdrop').style.display = 'flex';
  for (const details of form.querySelectorAll('details')) details.open = false;
  form.style.display = 'block';
  clearAccountForm();
  element('accountFormClose').focus();
  startAccountOAuth();
}

function clearAccountForm() {
  for (const id of ['accountEmailInput', 'accountLabelInput', 'accountAccessTokenInput', 'accountRefreshTokenInput', 'accountExpiryInput', 'accountCallbackUrlInput']) {
    const input = element(id);
    if (input) input.value = '';
  }
  element('accountFormError').textContent = '';
}

function requestAccountRiskAcknowledgment() {
  if (accountRiskAcknowledged) return Promise.resolve(true);
  if (accountRiskResolver) return Promise.resolve(false);
  const modal = element('accountRiskModal');
  const checkbox = element('accountRiskCheckbox');
  if (!modal || !checkbox) return Promise.resolve(false);
  accountRiskReturnFocus = document.activeElement;
  checkbox.checked = false;
  element('accountRiskAccept').disabled = true;
  element('accountRiskError').hidden = true;
  modal.style.display = 'flex';
  const result = new Promise(resolve => { accountRiskResolver = resolve; });
  checkbox.focus();
  return result;
}

function finishAccountRiskAcknowledgment(accepted) {
  if (accountRiskSaving) return;
  const resolve = accountRiskResolver;
  accountRiskResolver = null;
  element('accountRiskModal').style.display = 'none';
  const focusTarget = accountRiskReturnFocus?.isConnected ? accountRiskReturnFocus : element('accountAddBtn');
  accountRiskReturnFocus = null;
  focusTarget?.focus();
  resolve?.(accepted);
}

async function acceptAccountRisk() {
  const checkbox = element('accountRiskCheckbox');
  if (!accountRiskResolver || accountRiskSaving || !checkbox?.checked) return;
  accountRiskSaving = true;
  const button = element('accountRiskAccept');
  const errorNode = element('accountRiskError');
  const modal = element('accountRiskModal');
  button.disabled = true;
  button.textContent = '正在保存…';
  checkbox.disabled = true;
  element('accountRiskClose').disabled = true;
  element('accountRiskCancel').disabled = true;
  errorNode.hidden = true;
  modal.setAttribute('aria-busy', 'true');
  try {
    await api.configure({ accountRiskAcknowledged: true });
    accountRiskAcknowledged = true;
  } catch (error) {
    errorNode.textContent = `确认状态未能保存，请重试：${error.message}`;
    errorNode.hidden = false;
  } finally {
    accountRiskSaving = false;
    button.textContent = '确认并继续';
    button.disabled = !checkbox.checked;
    checkbox.disabled = false;
    element('accountRiskClose').disabled = false;
    element('accountRiskCancel').disabled = false;
    modal.removeAttribute('aria-busy');
  }
  if (accountRiskAcknowledged) finishAccountRiskAcknowledgment(true);
}

async function runAccountAction(action) {
  if (!await requestAccountRiskAcknowledgment()) return;
  try { await action(); }
  catch (error) { report(error); }
}

function finishAccountConfirmation(confirmed) {
  const resolver = accountConfirmResolver;
  accountConfirmResolver = null;
  const modal = element('accountConfirmModal');
  if (modal) modal.style.display = 'none';
  if (resolver) modalOpener?.focus();
  resolver?.(confirmed);
}

function requestAccountConfirmation({ title, message, confirmText = '确认', danger = false }) {
  const modal = element('accountConfirmModal');
  const titleNode = element('accountConfirmTitle');
  const messageNode = element('accountConfirmMessage');
  const confirmButton = element('accountConfirmOk');
  if (!modal || !titleNode || !messageNode || !confirmButton) return Promise.resolve(false);
  if (accountConfirmResolver) finishAccountConfirmation(false);
  titleNode.textContent = title;
  messageNode.textContent = message;
  confirmButton.textContent = confirmText;
  confirmButton.classList.toggle('account-confirm-danger', danger);
  modalOpener = document.activeElement;
  modal.style.display = 'flex';
  element('accountConfirmCancel').focus();
  return new Promise(resolve => { accountConfirmResolver = resolve; });
}

async function saveAccount() {
  const errorNode = element('accountFormError');
  const button = element('accountFormSave');
  const body = {
    email: element('accountEmailInput').value.trim(),
    label: element('accountLabelInput').value.trim(),
    accessToken: element('accountAccessTokenInput').value.trim(),
    refreshToken: element('accountRefreshTokenInput').value.trim(),
    expiryTimestamp: element('accountExpiryInput').value.trim()
  };
  if (!body.email || (!body.accessToken && !body.refreshToken)) {
    errorNode.textContent = '请填写邮箱，并至少提供一个 access token 或 refresh token。';
    return;
  }
  button.disabled = true;
  errorNode.textContent = '';
  try {
    const result = await api.addAccount(body);
    accountPanel.select(result.account?.id);
    renderAccounts(result.accounts);
    showNotice(`已添加 ${body.email}`);
    appendLog('ACCOUNT', `已保存账号 ${body.email}`, 'tag-proxy');
    clearAccountForm();
    showAccountForm(false);
  } catch (error) {
    errorNode.textContent = error.message;
    report(error);
  } finally {
    button.disabled = false;
  }
}

async function importCurrentAccount() {
  const button = element('accountImportBtn');
  if (button?.disabled) return;
  importPending = true;
  const originalText = button?.textContent || '导入当前登录';
  if (button) {
    button.disabled = true;
    button.textContent = '读取中…';
  }
  try {
    const result = await api.importCurrentAccount(viewedTarget);
    accountPanel.select(result.account.id);
    renderAccounts(result.accounts);
    showNotice(`已导入 ${result.account.email}`);
    const source = result.source ? `（${result.source}）` : '';
    appendLog('ACCOUNT', `已导入当前登录账号 ${result.account.email}${source}`, 'tag-proxy');
  } catch (error) {
    report(error);
  } finally {
    importPending = false;
    if (button) {
      button.textContent = originalText;
      renderPhase();
    }
  }
}

async function switchAccount(accountId) {
  const account = accountState.accounts.find(item => item.id === accountId);
  const target = viewedTarget;
  if (!account || switching() || switchBlockedReason() || accountState.currentByTarget[target] === accountId) return;
  const targetName = targetLabel(target);
  const original = accountState.accounts.find(item => item.id === accountState.currentByTarget[target]);
  const source = original ? `从“${accountDisplayName(original)}”` : '';
  const message = target === 'cli'
    ? `CLI 将${source}切换到“${account.email}”。只重启 Antigravity++ 打开的 CLI。其他 CLI 会话可能共用登录文件，请先保存工作并退出这些会话。`
    : `${targetName}将${source}切换到“${account.email}”。只会重启所选客户端，请先保存工作。`;
  if (!await requestAccountConfirmation({
    title: '确认切换账号',
    message,
    confirmText: '切换并重启'
  })) return;
  if (target !== viewedTarget || switching() || switchBlockedReason()) return;
  switchPending = true;
  switchProgress = { target, accountId, state: 'working', stage: 'checking', revision: switchProgress?.revision || 0 };
  element('actionNotice').hidden = true;
  renderPhase();
  renderAccounts();
  try {
    if (target === 'cli') await confirmCliSettings();
    const result = await api.switchAccount({ accountId, target });
    switchProgress = { ...switchProgress, target, accountId, state: 'done', launched: result.launched, emailVerified: result.emailVerified };
    renderAccounts(result.accounts);
    showNotice(result.launched
      ? (result.emailVerified === false ? 'CLI 已登录，未返回邮箱，请在终端中核对账号。' : `${targetName}已启动，已核实登录账号为 ${account.email}。`)
      : '已保存选择，请配置客户端路径后启动并确认登录。');
  } catch (error) {
    switchProgress = { ...switchProgress, state: 'failed', error: error.message };
    report(error);
  } finally {
    switchPending = false;
    renderPhase();
    renderAccounts();
    try { renderStatus(await api.status()); } catch (error) { report(error); }
  }
}

async function refreshAccount(accountId) {
  try {
    const result = await api.refreshAccount(accountId);
    renderAccounts(result.accounts);
    showNotice(`已刷新 ${result.account.email} 的访问凭据`);
    appendLog('ACCOUNT', `已刷新 ${result.account.email} 的访问凭据`, 'tag-proxy');
  } catch (error) {
    report(error);
  }
}

async function deleteAccount(accountId) {
  const account = accountState.accounts.find(item => item.id === accountId);
  if (!account) return;
  if (!await requestAccountConfirmation({
    title: '确认删除账号',
    message: `确定删除账号“${accountDisplayName(account)}”吗？本地保存的凭据也会一并删除。`,
    confirmText: '确认删除',
    danger: true
  })) return;
  try {
    const result = await api.deleteAccount(accountId);
    renderAccounts(result.accounts);
    showNotice(`已删除本地账号 ${account.email}`);
    appendLog('ACCOUNT', `已删除账号 ${account.email}`, 'tag-proxy');
  } catch (error) {
    report(error);
  }
}

function queueConfiguration(payload) {
  settingsQueue = settingsQueue.catch(() => {}).then(() => api.configure(payload));
  return settingsQueue;
}

async function persistProxy(target) {
  const proxyEnabled = element('proxyToggle').checked;
  if (proxyEnabled && !validatePortInput(true)) {
    throw new Error(element('portInputError').textContent || '代理端口无效');
  }
  const payload = {
    port: proxyEnabled ? Number(element('proxyPortInput').value) : savedPort,
    enableProxy: proxyEnabled
  };
  if (target) payload.targetApp = target;
  const result = await queueConfiguration(payload);
  savedPort = result.settings?.port ?? payload.port;
  if (!element('proxyToggle').checked || Number(element('proxyPortInput').value) === savedPort) {
    portDraft = false;
    element('proxyPortInput').value = String(savedPort);
    updatePortSelection();
    validatePortInput();
  }
}

function setPendingAction(target, phase) {
  if (phase) pendingActions.set(target, phase);
  else pendingActions.delete(target);
  renderPhase();
  renderAccounts();
}

function actionFailed(target, error) {
  if (error.sessions) renderStatus(error);
  else if (sessionStates[target]?.phase !== 'running') sessionStates[target] = { phase: 'error' };
  if (viewedTarget === target) report(error);
  else appendLog('SYSTEM', targetLabel(target) + ' · ' + error.message, 'tag-alert');
}

async function launch() {
  const target = viewedTarget;
  if (target === 'cli' && (cliWatchPending || sessionStates.cli?.watchOnly)) return;
  if (switchingTarget(target) || pendingActions.has(target)) return;
  if (phaseFor(target) === 'running') { showProcessModal(); return; }
  if (sessionInUse(target)) return;
  if (!currentTargets[target]?.exists) { showPathModal(true); return; }
  const sharedProxyInUse = proxyLocked();
  setPendingAction(target, 'preparing');
  try {
    if (target === 'cli') await confirmCliSettings();
    if (sharedProxyInUse) await queueConfiguration({ targetApp: target });
    else await persistProxy(target);
    setPendingAction(target, 'launching');
    renderStatus(await api.launch(target));
  } catch (error) {
    actionFailed(target, error);
    if (target === viewedTarget && error.code === 'PROCESS_CONFLICT') showProcessModal();
    else if (target === viewedTarget && error.code === 'TARGET_NOT_FOUND') {
      showPathModal(true, '无法启动 ' + clientName(), error.message);
    }
  } finally {
    setPendingAction(target, null);
  }
}

async function toggleCliTakeover() {
  if (viewedTarget !== 'cli' || cliWatchPending || sessionInUse('cli')) return;
  const active = Boolean(sessionStates.cli?.watchOnly);
  cliWatchPending = true;
  element('actionNotice').hidden = true;
  renderPhase();
  renderAccounts();
  try {
    renderStatus(await api.setCliWatch(!active));
  } catch (error) {
    if (error.sessions) renderStatus(error);
    if (viewedTarget === 'cli') report(error);
    else appendLog('SYSTEM', 'CLI 版 · ' + error.message, 'tag-alert');
  } finally {
    cliWatchPending = false;
    renderPhase();
    renderAccounts();
  }
}

function showProcessModal() {
  restartTarget = viewedTarget;
  showPathModal(false);
  modalOpener = document.activeElement;
  element('processModalTitle').textContent = `重新启动 ${clientName()}？`;
  element('processModalDesc').textContent = viewedTarget === 'cli'
    ? '仅重启由 Antigravity++ 打开的 CLI 会话。请先保存工作，其他终端中的 CLI 将继续运行。'
    : '重新启动会退出此客户端及其后台进程。请先保存正在进行的工作。';
  element('processCleanBtn').textContent = viewedTarget === 'cli' ? '重启 CLI' : '清理并重新启动';
  element('processError').textContent = '';
  element('processModal').style.display = 'flex';
  element('processCancelBtn').focus();
}
function dismissProcessModal() {
  if (!cleanupPending) {
    element('processModal').style.display = 'none';
    modalOpener?.focus();
  }
}
async function cleanProcesses() {
  if (cleanupPending || restartTarget !== viewedTarget || switchingTarget()) return;
  const target = restartTarget;
  cleanupPending = true;
  element('processCleanBtn').disabled = true;
  element('processCancelBtn').disabled = true;
  element('processError').textContent = '正在清理，请稍候…';
  setPendingAction(target, 'cleaning');
  try {
    await settingsQueue.catch(() => {});
    renderStatus(await api.cleanAndLaunch(target));
    element('processModal').style.display = 'none';
  } catch (error) {
    actionFailed(target, error);
    element('processError').textContent = error.message;
  } finally {
    cleanupPending = false;
    setPendingAction(target, null);
    element('processCleanBtn').disabled = false;
    element('processCancelBtn').disabled = false;
  }
}

async function checkUpdate() {
  const btn = element('updateBtn');
  const actionLabel = element('updateActionText') || btn;
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  if (actionLabel) actionLabel.textContent = '↻ 检查中…';
  try {
    const result = await api.checkUpdate();
    appendLog('SYSTEM', result.message || '检查更新完成', result.updated ? 'tag-proxy' : 'tag-aa');
    if (result.status) renderStatus(result.status);
    if (actionLabel) actionLabel.textContent = result.updated ? '✓ 已更新' : '↻ 检查更新';
  } catch (error) {
    report(error);
    if (actionLabel) actionLabel.textContent = '↻ 重试';
  } finally {
    setTimeout(() => { if (btn) btn.disabled = false; }, 1200);
  }
}

function currentTheme() {
  const root = document.documentElement;
  return root.dataset.theme === 'light' || root.dataset.theme === 'dark'
    ? root.dataset.theme
    : (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
}

function applyTheme(theme, save = false) {
  document.documentElement.dataset.theme = theme;
  if (save) {
    try { localStorage.setItem('easyag-theme', theme); } catch {}
    void api.setTheme(theme).catch(() => {});
  }
  const btn = element('themeToggleBtn');
  const label = element('themeToggleText');
  if (label) label.textContent = theme === 'dark' ? '切换浅色外观' : '切换深色外观';
  if (btn) btn.title = theme === 'dark' ? '当前外观: 深色 (点击切换浅色)' : '当前外观: 浅色 (点击切换深色)';
}

function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next, true);
}

async function copyLogs() {
  try {
    await navigator.clipboard.writeText(consoleBox.innerText);
    appendLog('SYSTEM', '日志已复制', 'tag-proxy');
  } catch {
    const range = document.createRange();
    range.selectNodeContents(consoleBox);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    appendLog('SYSTEM', '已选中日志，可手动复制', 'tag-warn');
  }
}

// 浏览选择可执行文件
async function browseTargetExe() {
  const btn = element('browseExeBtn');
  if (btn) btn.disabled = true;
  try {
    const res = viewedTarget === 'cli' ? await api.browseCliPath(false) : await api.browseExe(viewedTarget);
    if (res?.ok && res.path) {
      const saved = viewedTarget === 'cli'
        ? await api.setTargetPath({ target: 'cli', path: res.path })
        : res;
      appendLog('SYSTEM', `已配置 ${clientName()} 路径: ${res.path}`, 'tag-proxy');
      showPathModal(false);
      if (saved.status) renderStatus(saved.status);
    }
  } catch (err) {
    report(err);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// 保存手动输入的路径
async function saveCustomPath() {
  const input = element('customPathInput');
  const path = input ? input.value.trim() : '';
  if (!path) {
    showModalError('请输入有效的客户端路径');
    return;
  }
  try {
    const res = await api.setTargetPath({ target: viewedTarget, path });
    if (res?.ok) {
      appendLog('SYSTEM', `已保存 ${clientName()} 路径: ${res.path}`, 'tag-proxy');
      showPathModal(false);
      if (res.status) renderStatus(res.status);
    }
  } catch (err) {
    appendLog('SYSTEM', err.message, 'tag-alert');
    showModalError(err.message || '指定的文件路径不存在');
  }
}

// 恢复默认扫描路径
async function resetDefaultPath() {
  try {
    const res = await api.setTargetPath({ target: viewedTarget, path: '' });
    if (res?.ok) {
      appendLog('SYSTEM', `已恢复 ${clientName()} 默认检测路径`, 'tag-proxy');
      showPathModal(false);
      const input = element('customPathInput');
      if (input) input.value = '';
      if (res.status) renderStatus(res.status);
    }
  } catch (err) {
    report(err);
  }
}

const actions = {
  'dismiss-process': dismissProcessModal,
  'clean-process': cleanProcesses,
  launch,
  takeover: toggleCliTakeover,
  hide: () => api.hide(),
  'toggle-theme': toggleTheme,
  'check-update': checkUpdate,
  'copy-logs': copyLogs,
  'clear-logs': () => { consoleBox.replaceChildren(); clearActivity(); }
};

document.addEventListener('click', event => {
  const nav = event.target.closest('[data-view]');
  if (nav) {
    if (nav.dataset.view === 'accounts') void runAccountAction(() => openView('accounts'));
    else openView(nav.dataset.view);
    return;
  }
  const targetBtn = event.target.closest('[data-target]');
  if (targetBtn && !targetBtn.disabled) {
    if (viewedTarget !== targetBtn.dataset.target) element('actionNotice').hidden = true;
    userSelectedTarget = true;
    viewedTarget = targetBtn.dataset.target;
    renderPhase();
    renderAccounts();
    return;
  }
  const control = event.target.closest('[data-action],[data-port]');
  if (!control || control.disabled) return;
  const action = control.dataset.port !== undefined ? async () => {
    portDraft = true;
    element('proxyPortInput').value = control.dataset.port;
    updatePortSelection();
    await persistProxy();
  } : actions[control.dataset.action];
  if (action) Promise.resolve().then(() => action(control)).catch(report);
});

function dismissPathModal() {
  showPathModal(false);
}

for (const id of ['modalCloseBtn', 'modalCancelBtn']) {
  element(id)?.addEventListener('click', dismissPathModal);
}
element('accountAddBtn')?.addEventListener('click', () => runAccountAction(() => showAccountForm(true)));
element('accountImportBtn')?.addEventListener('click', () => runAccountAction(importCurrentAccount));
element('accountRiskCheckbox')?.addEventListener('change', event => {
  element('accountRiskAccept').disabled = accountRiskSaving || !event.target.checked;
});
element('accountRiskAccept')?.addEventListener('click', acceptAccountRisk);
for (const id of ['accountRiskClose', 'accountRiskCancel']) {
  element(id)?.addEventListener('click', () => finishAccountRiskAcknowledgment(false));
}
element('accountRiskModal')?.addEventListener('click', event => {
  if (event.target === element('accountRiskModal')) finishAccountRiskAcknowledgment(false);
});
element('accountFormClose')?.addEventListener('click', () => showAccountForm(false));
element('accountFormCancel')?.addEventListener('click', () => showAccountForm(false));
element('formBackdrop').addEventListener('click', event => {
  if (event.target === element('formBackdrop')) showAccountForm(false);
});
element('dismissNotice').addEventListener('click', () => { element('actionNotice').hidden = true; });
element('customPortBtn').addEventListener('click', () => {
  element('proxyPortInput').focus();
  element('proxyPortInput').select();
});
element('editTargetPath').addEventListener('click', () => showPathModal(true, '设置启动路径'));
element('accountOpenLink')?.addEventListener('click', openAccountOAuth);
element('accountCopyLink')?.addEventListener('click', copyAccountOAuth);
element('accountCallbackFill')?.addEventListener('click', completeAccountOAuthFromUrl);
element('accountFormSave')?.addEventListener('click', saveAccount);
element('accountConfirmClose')?.addEventListener('click', () => finishAccountConfirmation(false));
element('accountConfirmCancel')?.addEventListener('click', () => finishAccountConfirmation(false));
element('accountConfirmOk')?.addEventListener('click', () => finishAccountConfirmation(true));
element('accountCallbackUrlInput')?.addEventListener('input', event => {
  const button = element('accountCallbackFill');
  if (button) button.disabled = !event.target.value.trim();
});
element('accountCallbackUrlInput')?.addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    completeAccountOAuthFromUrl();
  }
});
element('processModal')?.addEventListener('click', event => {
  if (event.target === element('processModal')) dismissProcessModal();
});
element('accountConfirmModal')?.addEventListener('click', event => {
  if (event.target === element('accountConfirmModal')) finishAccountConfirmation(false);
});
element('pathModal')?.addEventListener('click', event => {
  if (event.target === element('pathModal')) dismissPathModal();
});
const dialogDismissals = {
  accountRiskModal: () => finishAccountRiskAcknowledgment(false),
  accountConfirmModal: () => finishAccountConfirmation(false),
  formBackdrop: () => showAccountForm(false),
  processModal: dismissProcessModal,
  pathModal: dismissPathModal
};
function visibleDialog() {
  return Object.keys(dialogDismissals).map(element).find(node => node.style.display === 'flex');
}
document.addEventListener('keydown', event => {
  const dialog = visibleDialog();
  if (!dialog) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    dialogDismissals[dialog.id]();
  } else if (event.key === 'Tab') {
    const controls = [...dialog.querySelectorAll('button:enabled, input:enabled, summary')].filter(control => control.getClientRects().length);
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (!dialog.contains(document.activeElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  }
});

element('browseExeBtn')?.addEventListener('click', browseTargetExe);
element('savePathBtn')?.addEventListener('click', saveCustomPath);
element('resetPathBtn')?.addEventListener('click', resetDefaultPath);
element('customPathInput')?.addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    e.preventDefault();
    saveCustomPath();
  }
});

element('proxyPortInput').addEventListener('input', () => {
  portDraft = true;
  updatePortSelection();
  validatePortInput(false);
});
for (const id of ['proxyPortInput', 'proxyToggle']) {
  element(id).addEventListener('change', () => {
    updateProxyUi(element('proxyToggle').checked);
    if (!element('proxyToggle').checked || validatePortInput(true)) persistProxy().catch(report);
  });
}
element('cliStatusLineToggle').addEventListener('change', event => saveEnhancements(['enableCliStatusLine'], event.target.checked));
const directoryInput = element('cliWorkingDirectoryInput');
function saveCliDirectory(directory) {
  directoryInput.value = directory;
  directoryDraft = true;
  const saving = queueConfiguration({ cliWorkingDirectory: directory });
  directorySave = saving;
  saving.then(() => {
    if (directorySave !== saving || directoryInput.value !== directory) return;
    directoryDraft = false;
    directoryInput.removeAttribute('aria-invalid');
    element('cliDirectoryError').textContent = '';
  }, error => {
    if (directorySave !== saving || directoryInput.value !== directory) return;
    directoryInput.setAttribute('aria-invalid', 'true');
    element('cliDirectoryError').textContent = error.message;
  }).finally(() => {
    if (directorySave === saving) directorySave = null;
    updateEnhancementMonitorUi();
    renderAccounts();
  });
  updateEnhancementMonitorUi();
}
async function confirmCliSettings() {
  if (directoryDraft && !directorySave) saveCliDirectory(directoryInput.value.trim());
  await (directorySave || settingsQueue);
  if (element('cliDirectoryError').textContent) throw new Error(element('cliDirectoryError').textContent);
  if (unavailableDirectory()) throw new Error(element('cliDirectoryHint').textContent);
}
directoryInput.addEventListener('input', () => {
  directoryDraft = true;
  element('cliDirectoryClear').hidden = !directoryInput.value;
  renderCliDirectoryHint();
});
directoryInput.addEventListener('change', () => saveCliDirectory(directoryInput.value.trim()));
directoryInput.addEventListener('keydown', event => {
  if (event.key === 'Enter') directoryInput.blur();
});
element('cliDirectoryClear').addEventListener('click', () => saveCliDirectory(''));
for (const row of document.querySelectorAll('[data-directory]')) {
  row.querySelector('button').addEventListener('click', () => {
    const option = cliWorkingDirectoryOptions?.[row.dataset.directory];
    if (option?.accessible && viewedTarget === 'cli' && !sessionInUse('cli')) saveCliDirectory(option.path);
  });
}
element('cliDirectoryBrowse').addEventListener('click', async () => {
  directoryPickerOpen = true;
  renderPhase();
  try {
    const result = await api.browseCliPath(true);
    if (result.path && viewedTarget === 'cli' && !sessionInUse('cli')) saveCliDirectory(result.path);
  } catch (error) {
    report(error);
  } finally {
    directoryPickerOpen = false;
    renderPhase();
  }
});
function saveEnhancements(keys, enabled) {
  const patch = Object.fromEntries(keys.map(key => [key, enabled]));
  Object.assign(enhancements, patch);
  for (const key of keys) pendingEnhancements.set(key, patch);
  updateEnhancementMonitorUi();
  queueConfiguration(patch).catch(async error => {
    report(error);
    try {
      const actual = await api.status();
      for (const key of keys) if (pendingEnhancements.get(key) === patch) enhancements[key] = actual[key];
      updateEnhancementMonitorUi();
    } catch { /* The next status poll reconciles the controls. */ }
  }).finally(() => {
    for (const key of keys) if (pendingEnhancements.get(key) === patch) pendingEnhancements.delete(key);
  });
}
function saveI18nMode(value) {
  if (!['community', 'official'].includes(value) || pendingI18nMode !== null) return;
  const previous = i18nMode;
  i18nMode = value;
  pendingI18nMode = value;
  updateEnhancementMonitorUi();
  queueConfiguration({ i18nMode: value }).then(() => {
    if (pendingI18nMode === value) pendingI18nMode = null;
    updateEnhancementMonitorUi();
  }).catch(async error => {
    if (pendingI18nMode !== value) return;
    i18nMode = previous;
    pendingI18nMode = null;
    report(error);
    try { renderStatus(await api.status()); } catch {}
    updateEnhancementMonitorUi();
  });
}
for (const [key, id] of Object.entries(enhancementControls)) {
  element(id).addEventListener('change', event => saveEnhancements([key], event.target.checked));
}
element('enhancementMonitorToggle').addEventListener('change', event => saveEnhancements(applicableEnhancements(), event.target.checked));
element('i18nModeSelect').addEventListener('change', event => saveI18nMode(event.target.value));

async function init() {
  applyTheme(currentTheme());
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', e => {
    try {
      if (!localStorage.getItem('easyag-theme')) applyTheme(e.matches ? 'dark' : 'light');
    } catch {}
  });
  renderStatus(await api.status());
  for (const item of await api.logs()) appendLog(item.category, item.message, item.cls, item.at);
  stream = new EventSource('/api/events');
  stream.onmessage = event => {
    try {
      const message = JSON.parse(event.data);
      renderStatus(message);
      if (message.category) appendLog(message.category, message.message, message.cls, message.at);
    } catch (error) { report(error); }
  };
  async function refreshStatus(checkProcesses = false) {
    if (refreshing && !checkProcesses) return;
    const sequence = ++refreshSequence;
    refreshing = true;
    try {
      const status = await (checkProcesses ? api.refreshSessions() : api.status());
      if (sequence === refreshSequence) renderStatus(status);
    }
    catch { /* EventSource and the next poll reconnect without ending the backend session. */ }
    finally { if (sequence === refreshSequence) refreshing = false; }
  }
  // Recheck clients opened outside the launcher while its window was hidden.
  window.addEventListener('focus', () => refreshStatus(true));
  pollTimer = setInterval(refreshStatus, 3000);
}

window.addEventListener('pagehide', () => { clearInterval(pollTimer); stream?.close(); });
init().catch(error => { document.body.dataset.uiState = 'error'; report(error); });
