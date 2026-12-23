const { spawn } = require('node:child_process');
const { buildProxyLaunch } = require('../features/proxy');

const CLI_WATCH_LOCK = Object.freeze({
  ok: false, code: 'CLI_WATCH_ACTIVE', error: 'CLI 处于仅接管模式，请先停止监听。'
});

class Session {
  constructor({ settings, desktop, cdp, events, host, testMode = false, spawnProcess = spawn, onStart = () => {}, beforeLaunch = async () => {}, targetId = null, onChange, cliWatchIntervalMs = 1500 }) {
    Object.assign(this, { settings, desktop, cdp, events, host, testMode, spawnProcess, onStart, beforeLaunch, targetId, onChange, cliWatchIntervalMs });
    this.phase = 'idle';
    this.child = null;
    this.closed = false;
    this.generation = 0;
    this.activeTarget = null;
    this.cliWatch = null;
  }

  resolveTarget(requested) {
    const settings = this.settings.get();
    const preferred = requested || this.targetId || settings.targetApp;
    if (this.desktop?.resolveTarget) {
      return this.desktop.resolveTarget(preferred, settings);
    }
    const target = this.desktop?.locate ? this.desktop.locate(preferred || 'hub', settings) : { exists: true, appExe: 'Antigravity' };
    return { id: target.id || 'hub', name: target.appName || target.name || 'Antigravity', ...target };
  }

  snapshot(info) {
    const target = this.activeTarget || info || (this.targetId ? { id: this.targetId } : this.resolveTarget());
    const running = this.phase === 'running';
    const connected = running && Boolean(this.cdp?.status?.cdpSockets);
    // An external CLI is visible to the user, but never a child we can control.
    return {
      phase: this.phase,
      clientRunning: running,
      managed: running && !this.cliWatch && (target.id === 'cli' || Boolean(this.child) || connected),
      source: running ? (this.cliWatch ? 'external' : this.child ? 'launched' : 'attached') : null,
      ...(this.cliWatch && {
        watchOnly: true, watchError: this.cliWatch.error,
        processCount: this.cliWatch.processes.length, processes: this.cliWatch.processes
      }),
      cdpSockets: connected ? this.cdp.status.cdpSockets : 0,
      cdpLoopRunning: running && Boolean(this.cdp?.status?.cdpLoopRunning),
      cdpError: running ? this.cdp?.status?.cdpError || '' : '',
      pid: this.child?.pid || null,
      activeTarget: target.id || 'hub',
      targetName: target.name || ({ hub: 'Antigravity', ide: 'Antigravity IDE', cli: 'Antigravity CLI' })[target.id]
    };
  }

  change(phase) {
    this.phase = phase;
    if (this.onChange) this.onChange();
    else this.events.publish(this.snapshot());
  }

  setCliWatch(enabled) {
    if (this.closed || this.targetId !== 'cli' || typeof enabled !== 'boolean') {
      return { ok: false, code: 'UNAVAILABLE', error: '当前无法设置 CLI 监听' };
    }
    if (enabled === Boolean(this.cliWatch)) return { ok: true };
    if (!enabled) {
      this.clearCliWatch();
      this.change('idle');
      this.events.log('SYSTEM', '已停止监听，外部 CLI 不受影响', 'tag-proxy');
      return { ok: true };
    }
    if (!['idle', 'error'].includes(this.phase) || this.finishing) {
      return { ok: false, code: 'BUSY', error: '请先结束本启动器的 CLI 会话。' };
    }
    this.generation++; // Ignore an older, still pending check for a terminal helper.
    const watch = this.cliWatch = { processes: [], error: '', timer: null, controller: new AbortController() };
    this.change('waiting');
    this.events.log('SYSTEM', '正在等待外部启动 Antigravity CLI', 'tag-proxy');
    const poll = async () => {
      let processes = watch.processes, error = '';
      try {
        processes = await this.desktop.listExternalCli(this.settings.get(), watch.controller.signal);
      } catch {
        error = '暂时无法确认 CLI 进程或签名，正在自动重试。';
      }
      // One scan at a time. A stop, close or new watch invalidates old results.
      if (this.cliWatch !== watch || this.closed) return;
      // A replacement between polls can keep the count (and even PID) unchanged.
      if (JSON.stringify(processes) !== JSON.stringify(watch.processes) || error !== watch.error) {
        watch.processes = processes;
        watch.error = error;
        this.change(processes.length ? 'running' : 'waiting');
        const message = processes.length ? '已接管外部 CLI 的运行监测（' + processes.length + ' 个进程）' : '正在等待外部启动 Antigravity CLI';
        this.events.log('SYSTEM', error || message, error ? 'tag-warn' : 'tag-proxy');
      }
      if (this.cliWatch === watch) {
        watch.timer = setTimeout(poll, error ? Math.min(5000, this.cliWatchIntervalMs * 4) : this.cliWatchIntervalMs);
        watch.timer.unref?.();
      }
    };
    void poll();
    return { ok: true };
  }

  clearCliWatch() {
    if (!this.cliWatch) return;
    clearTimeout(this.cliWatch.timer);
    this.cliWatch.controller.abort();
    this.cliWatch = null;
  }

  async launch(requested) {
    if (this.cliWatch) return CLI_WATCH_LOCK;
    if (this.closed) return { ok: false, error: 'Antigravity++ 正在退出' };
    if (requested !== undefined && !['hub', 'ide', 'cli'].includes(requested)) return { ok: false, error: '未知的客户端' };
    if (requested && ((this.targetId && this.targetId !== requested) || (this.activeTarget && this.activeTarget.id !== requested))) {
      return { ok: false, error: '另一个客户端正在使用中', code: 'TARGET_CHANGED' };
    }
    if (this.phase === 'running') return { ok: true, alreadyRunning: true };
    if (['preparing', 'launching', 'cleaning'].includes(this.phase)) return { ok: false, error: '正在启动，请稍候' };
    const generation = ++this.generation;
    this.change('preparing');
    try {
      const target = this.resolveTarget(requested);
      if (this.targetId && target.id !== this.targetId) throw Object.assign(new Error('客户端与会话不匹配'), { code: 'TARGET_CHANGED' });
      if (!target.exists) throw Object.assign(new Error(`未找到 ${target.name}: ` + target.appExe), { code: 'TARGET_NOT_FOUND' });
      const isRunning = await this.desktop.running(target);
      if (this.closed || generation !== this.generation) throw new Error('启动已取消');
      if (isRunning) {
        this.observe(target);
        return { ok: false, code: 'PROCESS_CONFLICT', error: `${target.name} 已在运行。如需重新启动，请先保存工作。` };
      }
      await this.beforeLaunch(target);
      if (this.closed || generation !== this.generation) throw new Error('启动已取消');
      const settings = this.settings.get();
      this.activeTarget = target;
      if (target.id === 'cli') {
        this.change('launching');
        const terminal = await this.desktop.launchCli(target, settings);
        if (this.closed || generation !== this.generation) throw new Error('启动已取消');
        this.child = terminal;
        this.change('running');
        this.monitorTarget(target);
        const network = settings.enableProxy ? '本地代理 127.0.0.1:' + settings.port : '未注入代理';
        this.events.log('SYSTEM', '已在终端启动 Antigravity CLI（' + network + '）', 'tag-proxy');
        this.host.hide();
        return { ok: true, target: target.id };
      }
      if (target.profile && this.cdp) this.cdp.profile = target.profile;
      if (this.cdp) this.cdp.target = target.id;
      this.change('launching');
      const portInfo = target.capabilities?.cdp !== false && this.cdp?.preparePort
        ? await this.cdp.preparePort()
        : { port: this.cdp?.port, fallbackFrom: null, occupier: '', exhausted: false };
      if (portInfo.fallbackFrom) {
        this.events.log('SYSTEM', `CDP 端口 ${portInfo.fallbackFrom} 已被占用（${portInfo.occupier}），已自动切换至 ${portInfo.port}`, 'tag-warn');
      } else if (portInfo.exhausted) {
        this.events.log('SYSTEM', `CDP 端口 ${portInfo.port}-${portInfo.maxPort} 均被占用，汉化与上下文监控可能不可用`, 'tag-alert');
      }
      if (this.closed || generation !== this.generation) throw new Error('启动已取消');
      const withCdp = target.capabilities?.cdp !== false && !portInfo.exhausted;
      const launch = buildProxyLaunch(settings.port, withCdp ? portInfo.port : null, process.env, settings.enableProxy);
      const child = this.spawnProcess(target.appExe, launch.args, {
        env: launch.env, detached: false, stdio: 'ignore', windowsHide: false
      });
      this.child = child;
      let spawnError;
      child.once('error', error => { spawnError = error; });
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      if (spawnError) throw spawnError;
      child.once('exit', () => { if (this.child === child) void this.finish(`${target.name} 已关闭`); });
      if (this.closed || generation !== this.generation) {
        child.kill();
        throw new Error('启动已取消');
      }
      if (child.exitCode !== null && child.exitCode !== undefined) throw new Error(`${target.name} 启动后立即退出`);
      this.onStart({ target, pid: child.pid });
      this.change('running');
      if (withCdp) {
        // Native localization is written before spawn. CDP remains responsible
        // for the community dictionary and the optional in-page enhancements.
        this.cdp.start();
      }
      const netMsg = settings.enableProxy ? `本地代理 127.0.0.1:${settings.port}` : '直连网络';
      const cdpMsg = withCdp ? '，增强功能正在连接' : '';
      this.events.log('SYSTEM', `${target.name} 已启动（${netMsg}）${cdpMsg}`, 'tag-proxy');
      this.host.hide();
      return { ok: true, target: target.id };
    } catch (error) {
      this.child = null;
      this.activeTarget = null;
      if (!this.closed) this.change('error');
      this.events.log('SYSTEM', error.message, 'tag-alert');
      return { ok: false, error: error.message, code: error.code || 'LAUNCH_FAILED' };
    }
  }

  async cleanAndLaunch(expectedTarget) {
    if (this.cliWatch) return CLI_WATCH_LOCK;
    if (this.closed || ['preparing', 'launching', 'cleaning'].includes(this.phase)) return { ok: false, error: '当前正在处理启动，请稍候', code: 'BUSY' };
    const target = this.activeTarget || this.resolveTarget();
    if (expectedTarget !== undefined && target.id !== expectedTarget) {
      return { ok: false, error: '客户端已改变，请重新选择要重启的版本', code: 'TARGET_CHANGED' };
    }
    if (!(target.id === 'cli' ? this.resolveTarget('cli') : target).exists) return { ok: false, error: '可执行文件不存在，请重新指定路径', code: 'TARGET_NOT_FOUND' };
    const generation = ++this.generation;
    this.change('cleaning');
    if (target.id === 'cli') {
      try {
        await this.desktop.checkCli?.(this.resolveTarget('cli'), this.settings.get());
        if (this.closed || generation !== this.generation) return { ok: false, error: '重启已取消' };
      } catch (error) {
        if (!this.closed) {
          this.change(this.activeTarget ? 'running' : 'error');
          if (this.activeTarget) this.monitorTarget(this.activeTarget);
        }
        return { ok: false, error: error.message, code: 'CLI_PRECHECK_FAILED' };
      }
    }
    // Detach the old child first: its exit must not reset a new launch's state.
    this.child = null;
    clearInterval(this.monitor);
    try {
      if (this.finishing) await this.finishing;
      this.change('cleaning');
      if (target.id !== 'cli') await this.cdp.stop();
      if (!this.desktop.stop) throw new Error('当前环境不支持进程清理');
      const result = await this.desktop.stop(target, { cancelled: () => this.closed || generation !== this.generation });
      if (!result?.ok) throw new Error('仍有进程未退出，已停止重新启动，请检查权限或稍后重试');
      if (this.closed || generation !== this.generation) throw new Error('清理已取消');
      // Keep the normal running preflight; never bypass verification after cleanup.
      if (await this.desktop.running(target)) throw new Error('仍检测到同名进程，已停止重新启动');
      this.activeTarget = null;
      this.events.log('SYSTEM', `${target.name} 进程已清理，正在重新启动`, 'tag-proxy');
      this.change('idle');
      return this.launch(target.id);
    } catch (error) {
      this.activeTarget = null;
      if (!this.closed) this.change('error');
      this.events.log('SYSTEM', `清理失败: ${error.message}`, 'tag-alert');
      return { ok: false, error: error.message, code: 'CLEANUP_FAILED' };
    }
  }

  async stopOnly(expectedTarget) {
    if (this.cliWatch) return CLI_WATCH_LOCK;
    if (this.closed) return { ok: false, error: 'Antigravity++ 正在退出', code: 'CLOSED' };
    if (['preparing', 'launching', 'cleaning'].includes(this.phase)) {
      return { ok: false, error: '当前正在处理启动，请稍候', code: 'BUSY' };
    }
    if (this.phase === 'idle') return { ok: true, alreadyStopped: true };

    const target = this.activeTarget || this.resolveTarget();
    if (expectedTarget !== undefined && target.id !== expectedTarget) {
      return { ok: false, error: '另一个客户端正在使用中', code: 'TARGET_CHANGED' };
    }
    const generation = ++this.generation;
    this.change('cleaning');
    this.child = null;
    clearInterval(this.monitor);
    try {
      if (this.finishing) await this.finishing;
      if (target.id !== 'cli') await this.cdp.stop();
      if (!this.desktop.stop) throw new Error('当前环境不支持进程清理');
      const result = await this.desktop.stop(target, {
        cancelled: () => this.closed || generation !== this.generation
      });
      if (!result?.ok) throw new Error('仍有进程未退出，账号切换已停止，请检查权限或稍后重试');
      if (this.closed || generation !== this.generation) throw new Error('清理已取消');
      if (await this.desktop.running(target)) throw new Error('仍检测到同名进程，账号切换已停止');
      this.activeTarget = null;
      this.change('idle');
      this.events.log('SYSTEM', `${target.name} 已退出，可以切换账号`, 'tag-proxy');
      return { ok: true, target: target.id };
    } catch (error) {
      this.activeTarget = null;
      if (!this.closed) this.change('error');
      this.events.log('SYSTEM', `退出失败: ${error.message}`, 'tag-alert');
      return { ok: false, error: error.message, code: 'STOP_FAILED' };
    }
  }

  async attachExisting(requested, canAttach = () => true) {
    if (this.closed || this.testMode || !['idle', 'error'].includes(this.phase) || !canAttach()) return;
    const settings = this.settings.get();
    const generation = this.generation;
    let runningTarget = null;
    if (this.desktop?.detectRunningTarget) {
      runningTarget = await this.desktop.detectRunningTarget(requested || this.targetId || settings.targetApp, settings);
    } else {
      const candidate = this.resolveTarget(requested);
      if (await this.desktop?.running(candidate)) runningTarget = candidate;
    }
    if (!runningTarget || this.closed || generation !== this.generation || !canAttach()) return;
    if ((this.targetId && runningTarget.id !== this.targetId) || (requested && requested !== runningTarget.id)) return;
    const pathKey = { hub: 'customHubPath', ide: 'customIdePath', cli: 'customCliPath' }[runningTarget.id];
    if (settings[pathKey] !== this.settings.get()[pathKey]) return;
    this.generation++;
    this.observe(runningTarget);
  }

  observe(runningTarget) {
    this.activeTarget = runningTarget;
    if (runningTarget.id !== 'cli') {
      if (runningTarget.profile && this.cdp) this.cdp.profile = runningTarget.profile;
      if (this.cdp) this.cdp.target = runningTarget.id;
      this.onStart({ target: runningTarget, pid: null });
    }
    this.change('running');
    if (runningTarget.id !== 'cli' && runningTarget.capabilities?.cdp !== false) this.cdp.start();
    this.events.log('SYSTEM', `检测到 ${runningTarget.name} 正在运行`, 'tag-proxy');
    this.monitorTarget(runningTarget);
  }

  monitorTarget(runningTarget) {
    clearInterval(this.monitor);
    const monitorGeneration = this.generation;
    this.monitor = setInterval(async () => {
      if (this.monitoring || this.closed) return;
      this.monitoring = true;
      try {
        const running = await this.desktop.running(runningTarget);
        if (monitorGeneration === this.generation && !this.closed && !running) await this.finish(`${runningTarget.name} 已关闭`);
      } catch (error) {
        if (monitorGeneration === this.generation && !this.closed) {
          this.events.log('SYSTEM', `无法检查 ${runningTarget.name} 的运行状态，${error.message}`, 'tag-warn');
        }
      } finally { this.monitoring = false; }
    }, runningTarget.id === 'cli' ? 1500 : 3000);
    this.monitor.unref();
  }

  async finish(reason) {
    if (this.finishing) return this.finishing;
    this.finishing = (async () => {
      clearInterval(this.monitor);
      this.clearCliWatch();
      if ((this.activeTarget?.id || this.targetId) !== 'cli') await this.cdp?.stop();
      this.child = null;
      this.activeTarget = null;
      this.change('idle');
      this.events.log('SYSTEM', reason, 'tag-proxy');
      return { ok: true };
    })();
    try { return await this.finishing; } finally { this.finishing = null; }
  }

  async close(reason) {
    this.closed = true;
    this.generation++;
    return this.finish(reason);
  }
}

module.exports = { Session };
