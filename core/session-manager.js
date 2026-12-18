const TARGETS = Object.freeze(['hub', 'ide', 'cli']);

// A selected tab is only a preference. Every operation has one fixed owner.
class SessionManager {
  constructor({ sessions, settings, desktop, events, canAttach = () => true }) {
    this.sessions = sessions;
    this.settings = settings;
    this.desktop = desktop;
    this.events = events;
    this.canAttach = canAttach;
    this.checks = new Map();
    this.closed = false;
    this.revision = 0;
    for (const session of Object.values(sessions)) session.onChange = () => this.publish();
  }

  forTarget(id) {
    return TARGETS.includes(id) ? this.sessions[id] : undefined;
  }

  preferred() {
    const settings = this.settings.get();
    if (this.forTarget(settings.targetApp)) return settings.targetApp;
    const running = TARGETS.find(id => this.forTarget(id)?.phase === 'running');
    return running || this.desktop.resolveTarget('auto', settings).id;
  }

  states(targets = {}) {
    return Object.fromEntries(Object.entries(this.sessions).map(([id, session]) => [id, session.snapshot(targets[id])]));
  }

  publish() {
    if (!this.closed) this.events.publish({ sessions: this.states(), sessionRevision: ++this.revision });
  }

  snapshot(targets) {
    const sessions = this.states(targets);
    const selected = sessions[this.preferred()] || sessions.hub;
    return {
      ...selected, sessions, sessionRevision: this.revision,
      anyClientRunning: Object.values(sessions).some(item => item.clientRunning)
    };
  }

  async run(action, target) {
    if (this.closed) return { ok: false, code: 'CLOSED', error: 'Antigravity++ 正在退出' };
    const session = this.forTarget(target);
    if (!session) return { ok: false, code: 'UNKNOWN_TARGET', error: '未知或不支持的客户端' };
    return session[action](target);
  }

  launch(target = this.preferred()) { return this.run('launch', target); }
  cleanAndLaunch(target = this.preferred()) { return this.run('cleanAndLaunch', target); }
  stopOnly(target = this.preferred()) { return this.run('stopOnly', target); }

  setCliWatch(enabled) {
    const cli = this.forTarget('cli');
    if (this.closed || !cli) return { ok: false, code: 'UNAVAILABLE', error: 'CLI 监听仅支持 macOS' };
    if (enabled && !this.canAttach('cli')) return { ok: false, code: 'BUSY', error: '请等待 CLI 账号切换完成。' };
    return cli.setCliWatch(enabled);
  }

  async attachExisting() {
    if (this.closed) return;
    await Promise.all(Object.entries(this.sessions).map(([target, session]) => {
      if (this.checks.has(target)) return this.checks.get(target);
      const check = session.attachExisting(target, () => !this.closed && this.canAttach(target))
        .catch(error => this.events.log('SYSTEM', target + ' 接管现有进程失败，' + error.message, 'tag-warn'))
        .finally(() => this.checks.delete(target));
      this.checks.set(target, check);
      return check;
    }));
  }

  async close(reason) {
    this.closed = true;
    const results = await Promise.allSettled(Object.values(this.sessions).map(session => session.close(reason)));
    return { ok: results.every(result => result.status === 'fulfilled' && result.value?.ok !== false) };
  }
}

module.exports = { SessionManager, TARGETS };
