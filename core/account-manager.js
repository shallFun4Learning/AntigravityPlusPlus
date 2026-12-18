const { setTimeout: delay } = require('node:timers/promises');
const {
  tokenNeedsRefresh,
  refreshAccessToken
} = require('./accounts');
const {
  writeCredentials,
  readCurrentCredentials
} = require('../features/antigravity-credentials');

function targetId(value) {
  if (value === 'hub' || value === 'ide') return value;
  return null;
}

function publicResult(account, extra = {}) {
  return { ...extra, account };
}

function identityEmail(identity) {
  const email = typeof identity === 'string' ? identity : identity?.email;
  return typeof email === 'string' ? email.trim() : '';
}

function sourceLabel(source) {
  const value = typeof source === 'string' ? source : '';
  if (value.startsWith('文件凭据:')) return '本地文件凭据';
  if (value.startsWith('Antigravity 数据库:')) return 'Antigravity 本地数据库';
  if (value === 'macOS 钥匙串') return 'macOS 钥匙串';
  if (value === 'Linux Secret Service') return 'Linux Secret Service';
  return value || '当前登录状态';
}

function createAccountManager({
  store,
  settings,
  desktop,
  session,
  events,
  configure = async input => settings.update(input),
  credentialWriter = writeCredentials,
  credentialReader = readCurrentCredentials,
  identityReader = null,
  verificationDelays = [0, 500, 1000, 1500, 2000, 3000, 4000],
  confirmationDelay = 2000,
  verificationTimeout = 15000,
  resolveOAuthClient,
  fetchImpl = globalThis.fetch
}) {
  let switchStatus = null;
  let revision = 0;

  function updateSwitch(target, accountId, stage, state = 'working', detail = {}) {
    switchStatus = { target, accountId, stage, state, revision: ++revision, ...detail };
    events.publish?.({ accountSwitch: switchStatus });
  }

  function resolveTarget(requested) {
    const explicit = targetId(requested);
    if (explicit) return explicit;
    const current = settings.get();
    const target = desktop.resolveTarget
      ? desktop.resolveTarget(current.targetApp || 'auto', current)
      : { id: current.targetApp === 'ide' ? 'ide' : 'hub' };
    return target.id === 'ide' ? 'ide' : 'hub';
  }

  function targetInfo(target) {
    const current = settings.get();
    if (desktop.resolveTarget) return desktop.resolveTarget(target, current);
    if (desktop.locate) return desktop.locate(target, current);
    return { id: target, name: target, exists: false };
  }

  function checkSession(target) {
    if (['preparing', 'launching', 'cleaning'].includes(session.phase)) throw new Error('请等待客户端操作完成');
    if (session.phase === 'running' && session.activeTarget?.id && session.activeTarget.id !== target) {
      throw new Error('另一个客户端正在运行，请先退出后再切换账号');
    }
  }

  async function freshAccount(accountId, force = false) {
    const account = store.get(accountId);
    const secrets = store.getSecrets(accountId);
    if (!force && !tokenNeedsRefresh(account, secrets)) return { account, secrets };
    const refreshed = await refreshAccessToken(account, secrets, fetchImpl, resolveOAuthClient);
    const updated = store.updateToken(accountId, refreshed);
    return { account: store.get(updated.id), secrets: store.getSecrets(updated.id) };
  }

  async function verifyLogin(target, info, account, previous) {
    const generation = session.generation;
    const sameSession = () => session.phase === 'running' && generation === session.generation
      && (!session.activeTarget || session.activeTarget.id === target);
    const controller = new AbortController();
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(), verificationTimeout);
    const expired = new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
    const expected = account.email.trim().toLowerCase();
    const active = () => !signal.aborted && sameSession();
    async function readAfter(wait) {
      try {
        if (wait) await delay(wait, null, { signal });
        if (!active()) return '';
        const identity = await Promise.race([identityReader({ target, targetInfo: info, signal }), expired]);
        return active() ? identityEmail(identity).toLowerCase() : '';
      } catch {
        return '';
      }
    }
    let observed = '';
    let matchedOnce = false;
    try {
      for (const wait of verificationDelays) {
        if (!identityReader || !active()) break;
        observed = await readAfter(wait);
        if (!observed || observed !== expected || !active()) continue;
        // A startup identity can disappear as soon as the client finishes signing in.
        // Confirm even a match on the last retry, within the original timeout.
        matchedOnce = true;
        observed = await readAfter(confirmationDelay);
        if (observed === expected && active()) return;
      }
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
    if (!sameSession()) observed = '';
    if (!observed || observed !== previous?.email?.trim().toLowerCase()) store.clearCurrent(target);
    session.host?.show?.();
    if (!observed && sameSession() && target === 'hub' && account.hasAicodeScope === false) {
      throw new Error('未能核实登录状态。上次授权结果未包含 aicode 权限。若已退回登录页，请在 Antigravity 中重新登录并授权，再导入当前登录。');
    }
    if (matchedOnce && !observed && sameSession()) {
      throw new Error('曾检测到所选账号，但未能核实登录是否保持。若已退回登录页，请在 Antigravity 中重新登录并完成授权。');
    }
    throw new Error(observed
      ? '客户端登录的账号与所选账号不一致，请在 Antigravity 中重新登录所选账号。'
      : '未能核实客户端的登录账号，请在 Antigravity 中检查登录状态，必要时重新登录。');
  }

  async function restorePrevious(target, previous, previousSecrets, relaunch = false) {
    if (!previous || !previousSecrets) {
      store.clearCurrent(target);
      return;
    }
    try {
      await credentialWriter({
        target,
        targetInfo: targetInfo(target),
        account: previous,
        secrets: previousSecrets
      });
      store.setCurrent(previous.id, target);
      await configure({ targetApp: target });
      if (relaunch && targetInfo(target).exists) {
        const launchResult = await session.launch();
        if (!launchResult.ok) {
          events.log('ACCOUNT', `旧账号已恢复，但重新启动失败: ${launchResult.error}`, 'tag-alert');
        }
      }
    } catch (error) {
      events.log('ACCOUNT', `旧账号恢复失败: ${error.message}`, 'tag-alert');
      store.clearCurrent(target);
    }
  }

  return {
    get switchStatus() { return switchStatus; },
    list() {
      return {
        accounts: store.list(),
        currentByTarget: store.currentIds()
      };
    },

    add(input) {
      const account = store.add(input);
      events.log('ACCOUNT', `已添加账号 ${account.email}`, 'tag-proxy');
      return account;
    },

    async importCurrent(requestedTarget) {
      const target = resolveTarget(requestedTarget);
      const info = targetInfo(target);
      const credential = await credentialReader({
        target,
        targetInfo: info
      });
      if (!credential || typeof credential !== 'object') {
        throw new Error('当前登录状态无法识别');
      }

      let email = typeof credential.email === 'string' ? credential.email.trim() : '';
      if (!email && identityReader) {
        const identity = await identityReader({
          target,
          targetInfo: info,
          credential
        });
        email = identityEmail(identity);
      }
      if (!email) {
        throw new Error('已读取到当前登录凭据，但无法确认邮箱。请先启动对应的 Antigravity，再重试。');
      }

      const account = store.add({
        email,
        accessToken: credential.accessToken,
        refreshToken: credential.refreshToken,
        expiryTimestamp: credential.expiryTimestamp,
        idToken: credential.idToken,
        projectId: credential.projectId,
        isGcpTos: credential.isGcpTos
      });
      const source = sourceLabel(credential.source);
      events.log('ACCOUNT', `已从${source}导入账号 ${account.email}`, 'tag-proxy');
      return publicResult(account, {
        ok: true,
        target,
        source
      });
    },

    async refresh(accountId) {
      const { account } = await freshAccount(accountId, true);
      events.log('ACCOUNT', `已刷新账号 ${account.email} 的访问凭据`, 'tag-proxy');
      return account;
    },

    async switch(accountId, requestedTarget) {
      if (switchStatus?.state === 'working') throw new Error('正在切换账号，请等待本次操作完成');
      const target = resolveTarget(requestedTarget);
      const selected = store.get(accountId);
      if (selected.disabled) throw new Error(`账号已停用: ${selected.disabledReason || selected.email}`);
      const previous = store.current(target);
      const previousSecrets = previous ? store.getSecrets(previous.id) : null;
      const info = targetInfo(target);
      const advance = stage => updateSwitch(target, accountId, stage);
      advance('checking');
      let wasRunning = false;
      let restoreOnFailure = false;
      try {
        checkSession(target);
        // A failed refresh should leave the running client and current selection alone.
        const prepared = await freshAccount(accountId);
        const targetWasRunning = await desktop.running(info);
        checkSession(target);
        const sessionWasRunning = session.phase === 'running';
        wasRunning = sessionWasRunning || targetWasRunning;
        if (wasRunning) advance('stopping');
        if (sessionWasRunning) {
          const stopped = await session.stopOnly(target);
          if (!stopped.ok) throw Object.assign(new Error(stopped.error), { code: stopped.code || 'STOP_FAILED' });
        } else if (targetWasRunning) {
          if (!desktop.stop) throw Object.assign(new Error('当前环境不支持自动退出 Antigravity'), { code: 'STOP_FAILED' });
          const stopped = await desktop.stop(target, { cancelled: () => false });
          if (!stopped?.ok) throw Object.assign(new Error('Antigravity 未能退出，请稍后重试'), { code: 'STOP_FAILED' });
        }
        if (await desktop.running(info)) {
          throw Object.assign(new Error(`${info.name || target} 仍在运行，请先退出后再切换账号`), { code: 'PROCESS_CONFLICT' });
        }
        restoreOnFailure = true;
        advance('writing');
        await credentialWriter({
          target,
          targetInfo: info,
          account: prepared.account,
          secrets: prepared.secrets
        });
        await configure({ targetApp: target });

        let launchResult = { ok: true, launched: false };
        if (info.exists || wasRunning) {
          advance('launching');
          launchResult = await session.launch();
          if (!launchResult.ok) {
            throw Object.assign(new Error(launchResult.error), { code: launchResult.code || 'LAUNCH_FAILED' });
          }
          restoreOnFailure = false;
          launchResult = { ...launchResult, launched: true };
          advance('verifying');
          await verifyLogin(target, info, prepared.account, previous);
        }
        store.setCurrent(accountId, target);
        updateSwitch(target, accountId, 'complete', 'done', { launched: Boolean(launchResult.launched) });
        events.log('ACCOUNT', launchResult.launched
          ? `已核实登录账号 ${prepared.account.email}（${target === 'ide' ? 'IDE 版' : '桌面版'}）`
          : '已保存账号选择，待启动客户端后确认登录状态', 'tag-proxy');
        return publicResult(prepared.account, {
          ok: true,
          target,
          launched: Boolean(launchResult.launched),
          requiresLaunch: !launchResult.launched
        });
      } catch (error) {
        const failedAt = switchStatus.stage;
        if (restoreOnFailure) {
          advance('restoring');
          await restorePrevious(target, previous, previousSecrets, wasRunning);
        }
        updateSwitch(target, accountId, failedAt, 'failed', { error: error.message });
        throw error;
      }
    },

    async remove(accountId) {
      const account = store.get(accountId);
      if (session.phase !== 'idle' && Object.values(store.currentIds()).includes(accountId)) {
        throw new Error('当前账号正在使用，请先退出 Antigravity 后再删除');
      }
      store.remove(accountId);
      events.log('ACCOUNT', `已删除账号 ${account.email}`, 'tag-proxy');
      return { ok: true };
    },

    current(target) {
      const resolved = resolveTarget(target);
      return { target: resolved, account: store.current(resolved) };
    }
  };
}

module.exports = { createAccountManager };
