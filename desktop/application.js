const fs = require('node:fs');
const path = require('node:path');
const { createSettings, assertLaunchSettingsMutable } = require('../core/settings');
const { AccountStore } = require('../core/accounts');
const { resolveOAuthClient } = require('../core/oauth');
const { createAccountManager } = require('../core/account-manager');
const { Events } = require('../core/events');
const { Session } = require('../core/session');
const { writeJson } = require('../core/storage');
const { loadDictionary } = require('../features/i18n');
const { Updater } = require('../features/updater');
const { CdpHub, clientCdpPort } = require('../adapters/desktop/cdp');
const { rendererSource } = require('../adapters/desktop/renderer');
const { createNativeI18nStore } = require('../adapters/desktop/native-i18n');
const { createDesktopAdapter } = require('../adapters/desktop');
const { createCliLauncher, validateWorkingDirectory, cliWorkingDirectoryOptions } = require('../features/cli-launcher');
const { createCliAccounts } = require('../features/cli-accounts');
const { createHost } = require('./host');
const { createApi } = require('./api');
const { LanguageService } = require('../adapters/desktop/language-service');
const { ContextMonitor } = require('../features/context-monitor');
const { ConversationDbContext } = require('../features/conversation-db-context');
const { TranscriptContext } = require('../features/transcript-context');
const { QuotaMonitor } = require('../features/quota-monitor');
const { createProxyFetch } = require('../features/network');
const { createOAuthLogin } = require('../features/oauth-login');
const { SessionManager, TARGETS } = require('../core/session-manager');

async function readCurrentIdentity({ target, targetInfo, signal }, activeClient) {
  const client = activeClient ?? new LanguageService({
    profile: targetInfo?.profile,
    target
  });
  const result = await client.call('GetUserStatus', {}, signal);
  const email = result?.userStatus?.email;
  if (typeof email !== 'string' || !email.trim()) {
    throw new Error('Antigravity 当前登录状态没有返回邮箱');
  }
  return email.trim();
}

function createApplication({ rootDir, dataDir, native = false, testMode = false, fetchBytes, fetchImpl, onClose = () => {} }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const events = new Events(dataDir);
  const settings = createSettings(path.join(dataDir, 'settings.json'));
  const resolveAccountClient = key => resolveOAuthClient(key, { settings: settings.get() });
  const networkFetch = typeof fetchImpl === 'function'
    ? fetchImpl
    : createProxyFetch({ settings });
  const cliLauncher = createCliLauncher(dataDir);
  const cliAccounts = !testMode && process.platform === 'darwin' ? createCliAccounts(cliLauncher) : null;
  const desktop = createDesktopAdapter(testMode, { cliLauncher });
  let dictionary = loadDictionary(rootDir, dataDir);
  const host = createHost({ native, testMode, events });
  const languageServices = {};
  const contextMonitors = {};
  const quotaMonitors = {};
  const accountStore = new AccountStore(dataDir);
  const nativeI18n = createNativeI18nStore({
    dataDir,
    ...(testMode ? { home: path.join(dataDir, 'native-i18n-home') } : {})
  });
  const nativeI18nSelected = () => {
    const current = settings.get();
    return current.enableI18n === true && current.i18nMode === 'official';
  };
  let session;
  let accountManager;
  let oauthLogin;
  const cdpByTarget = {};
  for (const targetId of ['hub', 'ide']) {
    const targetInfo = desktop.resolveTarget(targetId, settings.get());
    let lastStatus;
    const languageService = new LanguageService({ profile: targetInfo.profile, target: targetId });
    const contextMonitor = new ContextMonitor(languageService, {
      fallback: new ConversationDbContext({ fallback: new TranscriptContext() })
    });
    const quotaMonitor = new QuotaMonitor(languageService);
    languageServices[targetId] = languageService;
    contextMonitors[targetId] = contextMonitor;
    quotaMonitors[targetId] = quotaMonitor;
    cdpByTarget[targetId] = new CdpHub({
      profile: targetInfo.profile,
      port: clientCdpPort(targetId),
      target: targetId,
      source: (binding, target) => {
        const current = settings.get();
        const nativeStatus = nativeI18n.statusSync();
        const nativeActive = nativeStatus.ok && nativeStatus.enabled && nativeStatus.locale === 'zh-CN';
        return rendererSource(dictionary, current, binding, target, {
          communityI18n: current.i18nMode !== 'official' || !nativeActive
        });
      },
      onMetrics: async (id, { quotaOnly, forceQuota } = {}) => {
        const current = settings.get();
        const running = session?.forTarget(targetId)?.phase === 'running' && !testMode;
        if (quotaOnly) {
          const quota = running && current.enableQuotaMonitor
            ? await quotaMonitor.sample(forceQuota)
            : { state: 'unavailable', source: null, groups: [] };
          return { conversationId: null, sampledAt: Date.now(), quota };
        }
        if (running && current.enableContextMonitor && id) return contextMonitor.sample(id);
        return { conversationId: id, state: 'unavailable', context: null, speed: null };
      },
      onStop: () => {
        contextMonitor.reset();
        quotaMonitor.reset();
        languageService.reset();
      },
      onStatus: status => {
        const key = JSON.stringify([status.cdpSockets, status.cdpTargets, status.cdpError, status.cdpPort]);
        if (lastStatus === key) return;
        lastStatus = key;
        session.publish();
      }
    });
  }
  const sessionMap = {};
  for (const targetId of TARGETS) {
    if (targetId === 'cli' && process.platform !== 'darwin') continue;
    sessionMap[targetId] = new Session({
      settings, desktop, cdp: cdpByTarget[targetId] || null, events, host, testMode, targetId,
      beforeLaunch: async target => {
        if (target.id !== 'hub') return;
        if (nativeI18nSelected()) {
          await nativeI18n.enable();
          events.log('I18N', '已启用 Antigravity 官方内置中文包，将由客户端在启动时读取', 'tag-i18n');
        } else {
          const result = await nativeI18n.disable();
          if (result.changed) events.log('I18N', '已恢复 Antigravity 中文设置，继续使用社区词库', 'tag-i18n');
        }
      },
      onStart: ({ target, pid }) => {
        const languageService = languageServices[targetId];
        if (languageService) {
          languageService.reset();
          languageService.profile = target.profile;
          languageService.target = target.id;
          languageService.parentPid = pid;
        }
        contextMonitors[targetId]?.reset();
        quotaMonitors[targetId]?.reset();
      }
    });
  }
  session = new SessionManager({
    sessions: sessionMap, settings, desktop, events,
    canAttach: target => {
      const pending = accountManager?.switchStatus;
      return pending?.state !== 'working' || pending.target !== target;
    }
  });
  const refreshRenderers = () => Promise.all(Object.values(cdpByTarget).map(item => item.refresh()));
  const updater = new Updater({
    rootDir, dataDir, settings, events,
    ...(fetchBytes ? { fetchBytes } : {}),
    onDictionaryUpdated: async () => {
      dictionary = loadDictionary(app.rootDir, dataDir);
      await refreshRenderers();
      const count = Object.keys(dictionary).length;
      events.publish({ dictEntries: count, ...updater.currentState() });
      return count;
    },
    onRuntimeUpdated: async nextRoot => {
      app.rootDir = nextRoot;
    }
  });
  let closing;
  const app = {
    rootDir, dataDir, events, settings, desktop, host, session, cdpByTarget, contextMonitors, quotaMonitors, updater,
    accountManager: null,
    oauthLogin: null,
    status() {
      const currentSettings = settings.get();
      const allTargets = desktop.discoverAllTargets ? desktop.discoverAllTargets(currentSettings) : {};
      const snapshot = session.snapshot(allTargets);
      const active = allTargets[snapshot.activeTarget];
      const selectedOfficial = currentSettings.enableI18n === true && currentSettings.i18nMode === 'official';
      const nativeStatus = nativeI18n.statusSync();
      const officialI18n = selectedOfficial ? {
        state: nativeStatus.ok && nativeStatus.managed && nativeStatus.enabled && nativeStatus.locale === 'zh-CN' ? 'active'
          : nativeStatus.ok ? 'pending' : 'fallback',
        version: '',
        error: nativeStatus.ok ? '' : '无法读取 Antigravity 用户存储，已保留社区词库',
        applied: nativeStatus.ok && nativeStatus.managed && nativeStatus.enabled && nativeStatus.locale === 'zh-CN'
      } : { state: 'disabled', version: '', error: '', applied: false };
      const bothInstalled = Boolean(allTargets.hub?.exists && allTargets.ide?.exists);
      const accounts = accountManager?.list() || { accounts: [], currentByTarget: { hub: null, ide: null, cli: null } };
      return {
        ...currentSettings, ...cdpByTarget[active.id]?.status, ...snapshot, ...updater.currentState(),
        cdpByTarget: Object.fromEntries(Object.entries(cdpByTarget).map(([id, value]) => [id, value.status])),
        officialI18n,
        nativeI18n: selectedOfficial || nativeStatus.managed ? nativeStatus : { ...nativeStatus, managed: false },
        ...(allTargets.cli ? { cliWorkingDirectoryOptions: cliWorkingDirectoryOptions({ home: cliLauncher.home }) } : {}),
        dictEntries: Object.keys(dictionary).length,
        capabilities: active.capabilities || desktop.capabilities,
        targets: allTargets,
        bothInstalled,
        accounts,
        accountSwitch: accountManager?.switchStatus || null,
        oauth: oauthLogin?.status() || { ok: true, state: 'idle', active: false }
      };
    },
    async reloadDictionary() {
      dictionary = loadDictionary(rootDir, dataDir);
      await refreshRenderers();
      const count = Object.keys(dictionary).length;
      events.publish({ dictEntries: count });
      return { ok: true, dictEntries: count };
    },
    async configure(input, { switching = false } = {}) {
      const assertMutable = () => {
        const pending = accountManager?.switchStatus;
        const changing = !switching && pending?.state === 'working' ? pending.target : null;
        // A watched external CLI does not use this launcher's proxy or launch
        // options, so it must not lock those settings.
        const phaseFor = id => id === changing ? 'preparing'
          : session.forTarget(id)?.cliWatch ? 'idle' : session.forTarget(id)?.phase;
        assertLaunchSettingsMutable(input, settings.get(), phaseFor);
      };
      assertMutable();
      if (input.targetApp === 'cli' && process.platform !== 'darwin') throw new Error('CLI 暂仅支持 macOS');
      if (typeof input.cliWorkingDirectory === 'string' && input.cliWorkingDirectory.trim()) {
        validateWorkingDirectory(input.cliWorkingDirectory.trim());
      }
      if (typeof input.customCliPath === 'string' && input.customCliPath.trim() && !testMode) {
        await cliLauncher.verifyExecutable(input.customCliPath.trim());
        assertMutable();
      }
      const previous = settings.get();
      const hubRunning = session.forTarget('hub')?.phase === 'running';
      const changingOfficialMode = input.i18nMode !== undefined && input.i18nMode !== previous.i18nMode;
      const changingOfficialSwitch = input.enableI18n !== undefined && input.enableI18n !== previous.enableI18n
        && (previous.i18nMode === 'official' || input.i18nMode === 'official');
      if (hubRunning && (changingOfficialMode || changingOfficialSwitch)) {
        throw new Error('请先退出桌面版，再切换官方中文包或汉化开关');
      }
      const next = settings.update(input);
      const contextChanged = next.enableContextMonitor !== previous.enableContextMonitor;
      const quotaChanged = next.enableQuotaMonitor !== previous.enableQuotaMonitor;
      if (contextChanged) Object.values(contextMonitors).forEach(item => item.reset());
      if (quotaChanged) Object.values(quotaMonitors).forEach(item => item.reset());
      if (contextChanged || quotaChanged) await refreshRenderers();
      else if (next.enableI18n !== previous.enableI18n || next.i18nMode !== previous.i18nMode) await cdpByTarget.hub.refresh();
      if (next.enableI18n !== previous.enableI18n) events.log('I18N', next.enableI18n ? '汉化已开启' : '汉化已关闭，原文已恢复', 'tag-i18n');
      if (next.i18nMode !== previous.i18nMode) {
        events.log('I18N', next.i18nMode === 'official'
          ? '已选择官方内置中文包，将在下次从 Antigravity++ 启动桌面版时应用'
          : '已选择社区词库兼容模式', 'tag-i18n');
        events.publish(app.status());
      }
      if (contextChanged) events.log('SYSTEM', next.enableContextMonitor ? '上下文圆环已开启' : '上下文圆环已关闭', 'tag-proxy');
      if (quotaChanged) events.log('SYSTEM', next.enableQuotaMonitor ? '模型用量圆环已开启' : '模型用量圆环已关闭', 'tag-proxy');
      if (input.enableProxy !== undefined && input.enableProxy !== previous.enableProxy) {
        events.log('SYSTEM', next.enableProxy ? `免 TUN 代理已开启（127.0.0.1:${next.port}）` : '免 TUN 代理已关闭（直连模式）', 'tag-proxy');
      }
      if (input.targetApp !== undefined && input.targetApp !== previous.targetApp) {
        const target = desktop.resolveTarget ? desktop.resolveTarget(next.targetApp, next) : { name: next.targetApp };
        events.log('SYSTEM', `已切换启动目标为: ${target.fullName || target.name}`, 'tag-proxy');
        events.publish(app.status());
      }
      if (input.customHubPath !== undefined && input.customHubPath !== previous.customHubPath) {
        events.log('SYSTEM', next.customHubPath ? `已更新桌面版路径: ${next.customHubPath}` : '已恢复桌面版默认检测路径', 'tag-proxy');
        events.publish(app.status());
      }
      if (input.customIdePath !== undefined && input.customIdePath !== previous.customIdePath) {
        events.log('SYSTEM', next.customIdePath ? `已更新 IDE 路径: ${next.customIdePath}` : '已恢复 IDE 默认检测路径', 'tag-proxy');
        events.publish(app.status());
      }
      if (input.customCliPath !== undefined && input.customCliPath !== previous.customCliPath) {
        events.log('SYSTEM', next.customCliPath ? `已更新 CLI 路径: ${next.customCliPath}` : '已恢复 CLI 默认检测路径', 'tag-proxy');
        events.publish(app.status());
      }
      if (input.cliWorkingDirectory !== undefined && input.cliWorkingDirectory !== previous.cliWorkingDirectory) {
        events.log('SYSTEM', next.cliWorkingDirectory ? `已更新 CLI 工作目录: ${next.cliWorkingDirectory}` : 'CLI 使用默认工作目录', 'tag-proxy');
        events.publish(app.status());
      }
      return next;
    },
    async start() {
      const port = await api.listen(native ? 0 : 19823);
      events.log('SYSTEM', `Antigravity++ 桌面内核就绪，已载入 ${Object.keys(dictionary).length} 条汉化词条`, 'tag-proxy');
      if (process.env.EASYAG_READY_FILE) writeJson(process.env.EASYAG_READY_FILE, { port, pid: process.pid });
      if (!native && !testMode) host.open(`http://127.0.0.1:${port}`);
      void session.attachExisting();
      return port;
    },
    close(reason) {
      if (closing) return closing;
      closing = (async () => {
        events.log('SYSTEM', '正在退出: ' + reason, 'tag-warn');
        await oauthLogin?.close();
        const result = await session.close(reason);
        host.dispose();
        api.close();
        onClose(result);
        return result;
      })();
      return closing;
    }
  };
  const api = createApi(app);
  app.api = api;
  accountManager = createAccountManager({
    store: accountStore,
    settings,
    desktop,
    session,
    events,
    configure: input => app.configure(input, { switching: true }),
    cliAccounts,
    identityReader: input => readCurrentIdentity(input, input.signal ? languageServices[input.target] : undefined),
    resolveOAuthClient: resolveAccountClient,
    fetchImpl: networkFetch
  });
  app.accountManager = accountManager;
  oauthLogin = createOAuthLogin({
    accountManager,
    host,
    events,
    resolveClient: resolveAccountClient,
    fetchImpl: networkFetch
  });
  app.oauthLogin = oauthLogin;
  return app;
}

module.exports = { createApplication };
