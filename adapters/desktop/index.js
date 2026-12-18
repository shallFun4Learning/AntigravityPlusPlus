const { stopTarget, canonicalTarget } = require('./process-control');
const {
  createCliProcessProbe,
  discoverAllTargets,
  resolveTarget,
  desktopRunning,
  detectRunningTarget
} = require('./discovery');

function createDesktopAdapter(testMode = false, { cliLauncher } = {}) {
  const defaultTarget = resolveTarget('auto');
  return {
    kind: 'desktop',
    profile: defaultTarget.profile,
    capabilities: defaultTarget.capabilities,
    discoverAllTargets: (settings = {}) => discoverAllTargets(settings),
    resolveTarget: (target = 'auto', settings = {}) => resolveTarget(target, settings),
    // Keep external discovery separate from the private helper's running/stop paths.
    listExternalCli: testMode ? async () => [] : createCliProcessProbe(cliLauncher?.verifyExecutable),
    detectRunningTarget: testMode ? async () => null : (async (pref = 'auto', settings = {}) => {
      if ((pref === 'cli' || pref === 'auto') && cliLauncher?.running()) return resolveTarget('cli', settings);
      return detectRunningTarget(pref, settings);
    }),
    locate: (target = 'hub', settings = {}) => resolveTarget(target, settings),
    running: testMode ? async () => false : (target, settings) => (target?.id || target) === 'cli'
      ? Boolean(cliLauncher?.running())
      : desktopRunning(target, settings),
    async checkCli(target, settings) {
      if (testMode || !cliLauncher || target?.id !== 'cli') throw new Error('当前环境无法启动 CLI');
      cliLauncher.ensureReady(settings);
      await cliLauncher.verifyExecutable(target.appExe);
    },
    launchCli: (target, settings) => {
      if (testMode || !cliLauncher || target?.id !== 'cli') throw new Error('当前环境无法启动 CLI');
      return cliLauncher.launch(target, settings);
    },
    stop: testMode ? async () => ({ ok: true }) : (target, options) => (target?.id || target) === 'cli'
      ? cliLauncher?.stop(options)
      : stopTarget(canonicalTarget(target), options)
  };
}

module.exports = { createDesktopAdapter };
