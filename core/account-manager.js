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
  if (value === 'hub' || value === 'ide' || value === 'cli') return value;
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
  fetchImpl = globalThis.fetch,
  cliAccounts = null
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
    if (requested != null && requested !== 'auto') throw new Error('未知的账号目标');
    const current = settings.get();
    const target = desktop.resolveTarget
      ? desktop.resolveTarget(current.targetApp || 'auto', current)
      : { id: current.targetApp === 'ide' ? 'ide' : current.targetApp === 'cli' ? 'cli' : 'hub' };
    return targetId(target.id) || 'hub';
  }

  function targetInfo(target) {
    const current = settings.get();
    if (desktop.resolveTarget) return desktop.resolveTarget(target, current);
    if (desktop.locate) return desktop.locate(target, current);
    return { id: target, name: target, exists: false };
  }

  function checkSession(target) {
    const targetSession = sessionFor(target);
    if (session.closed || targetSession.closed) throw new Error('Antigravity++ 正在退出');
    if (targetSession.cliWatch) throw new Error('CLI 正在监听外部进程，请先停止监听再操作账号。');
    if (targetSession.activeTarget && targetSession.activeTarget.id !== target) {
      throw new Error('另一个客户端正在运行，已取消对错误会话的操作');
    }
    if (['preparing', 'launching', 'cleaning'].includes(targetSession.phase)) throw new Error('请等待客户端操作完成');
  }

  function sessionFor(target) {
    const selected = session.forTarget ? session.forTarget(target) : session;
    if (!selected) throw new Error('当前环境不支持此客户端');
    return selected;
  }

  function requireCli(info) {
    if (!cliAccounts || info.id !== 'cli') throw new Error('当前环境不支持 Antigravity CLI 账号管理');
    if (!info.exists || !info.appExe) throw new Error('请先配置已安装的 Antigravity CLI 可执行文件');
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
    const targetSession = sessionFor(target);
    const generation = targetSession.generation;
    const sameSession = () => targetSession.phase === 'running' && generation === targetSession.generation
      && (!targetSession.activeTarget || targetSession.activeTarget.id === target);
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
    targetSession.host?.show?.();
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
        const launchResult = await sessionFor(target).launch(target);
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
      if (target === 'cli') {
        checkSession(target);
        requireCli(info);
      }
      const credential = target === 'cli'
        ? await cliAccounts.read()
        : await credentialReader({ target, targetInfo: info });
      if (!credential || typeof credential !== 'object') {
        throw new Error('当前登录状态无法识别');
      }

      let email = typeof credential.email === 'string' ? credential.email.trim() : '';
      if (!email && target !== 'cli' && identityReader) {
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
      const previousSecrets = previous && target !== 'cli' ? store.getSecrets(previous.id) : null;
      const info = targetInfo(target);
      const original = settings.get();
      function checkCliTarget() {
        if (target !== 'cli') return;
        const current = settings.get();
        const targetNow = targetInfo(target);
        requireCli(targetNow);
        if (targetNow.appExe !== info.appExe || ['customCliPath', 'cliWorkingDirectory', 'port', 'enableProxy', 'enableCliStatusLine']
          .some(key => current[key] !== original[key])) throw new Error('CLI 路径或启动设置已改变，请重新切换账号');
      }
      const advance = stage => updateSwitch(target, accountId, stage);
      advance('checking');
      let wasRunning = false;
      let restoreOnFailure = false;
      let stagedCredentials = null;
      let undoCredentials = null;
      try {
        checkSession(target);
        if (target === 'cli') requireCli(info);
        // A failed refresh should leave the running client and current selection alone.
        const prepared = await freshAccount(accountId);
        if (target === 'cli') {
          stagedCredentials = await cliAccounts.prepare({
            targetInfo: info, account: prepared.account, secrets: prepared.secrets, settings: original
          });
        }
        const targetWasRunning = await desktop.running(info);
        checkSession(target);
        checkCliTarget();
        const targetSession = sessionFor(target);
        const sessionWasRunning = targetSession.phase === 'running';
        wasRunning = sessionWasRunning || targetWasRunning;
        if (wasRunning) advance('stopping');
        if (sessionWasRunning) {
          const stopped = await targetSession.stopOnly(target);
          if (!stopped.ok) throw Object.assign(new Error(stopped.error), { code: stopped.code || 'STOP_FAILED' });
        } else if (targetWasRunning) {
          if (!desktop.stop) throw Object.assign(new Error('当前环境不支持自动退出 Antigravity'), { code: 'STOP_FAILED' });
          const stopped = await desktop.stop(info, { cancelled: () => session.closed || targetSession.closed });
          if (!stopped?.ok) throw Object.assign(new Error('Antigravity 未能退出，请稍后重试'), { code: 'STOP_FAILED' });
        }
        if (await desktop.running(info)) {
          throw Object.assign(new Error(`${info.name || target} 仍在运行，请先退出后再切换账号`), { code: 'PROCESS_CONFLICT' });
        }
        checkSession(target);
        checkCliTarget();
        restoreOnFailure = true;
        advance('writing');
        if (target === 'cli') {
          undoCredentials = stagedCredentials.activate();
        } else {
          await credentialWriter({ target, targetInfo: info, account: prepared.account, secrets: prepared.secrets });
        }
        await configure({ targetApp: target });

        let launchResult = { ok: true, launched: false };
        if (info.exists || wasRunning) {
          advance('launching');
          checkCliTarget();
          launchResult = await targetSession.launch(target);
          if (!launchResult.ok) {
            throw Object.assign(new Error(launchResult.error), { code: launchResult.code || 'LAUNCH_FAILED' });
          }
          // After a successful launch the client owns the live login. A failed
          // identity check must never stop a new session or rewrite its files.
          restoreOnFailure = false;
          launchResult = { ...launchResult, launched: true };
          advance('verifying');
          if (target === 'cli') {
            const generation = targetSession.generation;
            const emailVerified = await stagedCredentials.confirm();
            if (!await desktop.running(info) || targetSession.closed || targetSession.phase !== 'running'
              || targetSession.generation !== generation || targetSession.activeTarget?.id !== 'cli') {
              throw new Error('CLI 会话已退出或发生变化，无法核实登录账号。');
            }
            if (!emailVerified) {
              store.clearCurrent(target);
              targetSession.host?.show?.();
              updateSwitch(target, accountId, 'complete', 'done', { launched: true, emailVerified: false });
              events.log('ACCOUNT', 'CLI 已登录，未返回邮箱，请在终端中核对账号。', 'tag-warn');
              return publicResult(prepared.account, {
                ok: true, target, launched: true, emailVerified: false, requiresLaunch: false
              });
            }
          } else {
            await verifyLogin(target, info, prepared.account, previous);
          }
        }
        store.setCurrent(accountId, target);
        const detail = { launched: Boolean(launchResult.launched), ...(target === 'cli' ? { emailVerified: true } : {}) };
        updateSwitch(target, accountId, 'complete', 'done', detail);
        events.log('ACCOUNT', launchResult.launched
          ? `已核实登录账号 ${prepared.account.email}（${target === 'ide' ? 'IDE 版' : target === 'cli' ? 'CLI 版' : '桌面版'}）`
          : '已保存账号选择，待启动客户端后确认登录状态', 'tag-proxy');
        return publicResult(prepared.account, {
          ok: true,
          target,
          ...detail,
          requiresLaunch: !launchResult.launched
        });
      } catch (error) {
        const failedAt = switchStatus.stage;
        try {
          if (restoreOnFailure) {
            advance('restoring');
            if (target !== 'cli') {
              await restorePrevious(target, previous, previousSecrets, wasRunning);
            } else {
              // A previous CLI login need not be present in the account store.
              undoCredentials?.();
              if (wasRunning && !session.closed && undoCredentials) {
                checkCliTarget();
                const restarted = await sessionFor('cli').launch('cli');
                if (!restarted.ok) throw new Error('原登录已恢复，但未能重新启动 CLI。');
              } else if (!wasRunning && original.targetApp && original.targetApp !== target && !session.closed) {
                await configure({ targetApp: original.targetApp });
              }
            }
          } else if (target === 'cli' && failedAt === 'verifying') {
            store.clearCurrent(target);
            sessionFor(target).host?.show?.();
          }
        } catch (restoreError) {
          if (target === 'cli') {
            try { store.clearCurrent(target); } catch { /* The index may be unwritable. */ }
            sessionFor(target).host?.show?.();
          }
          error = new Error(`${error.message}。自动恢复未完成。${restoreError.message}`);
          events.log('ACCOUNT', error.message, 'tag-alert');
        }
        updateSwitch(target, accountId, failedAt, 'failed', { error: error.message });
        throw error;
      }
    },

    async remove(accountId) {
      if (switchStatus?.state === 'working') throw new Error('正在切换账号，请等待本次操作完成');
      const account = store.get(accountId);
      const runningForAccount = Object.entries(store.currentIds()).some(([target, id]) => id === accountId
        && ['preparing', 'launching', 'cleaning', 'running'].includes((session.forTarget ? session.forTarget(target) : session)?.phase));
      if (runningForAccount) {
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
