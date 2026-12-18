const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { listTargetProcesses } = require('./process-control');
const run = promisify(execFile);

function normalizePath(value) {
  if (!value || process.platform !== 'win32') return value;
  if (value.startsWith('\\\\?\\UNC\\')) return '\\\\' + value.slice(8);
  return value.startsWith('\\\\?\\') ? value.slice(4) : value;
}

function findFromRegistry(name) {
  if (process.platform !== 'win32') return null;
  const roots = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  ];
  for (const root of roots) {
    try {
      const output = execFileSync('reg.exe', ['query', root, '/s', '/f', name], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true
      });
      for (const line of output.split(/\r?\n/)) {
        const match = line.match(/^\s*(?:DisplayIcon|InstallLocation)\s+REG_SZ\s+(.+)$/i);
        if (!match) continue;
        let candidate = match[1].trim().replace(/^["']|["']$/g, '').replace(/,\d+$/, '');
        // If searching for Standalone Antigravity, avoid matching Antigravity IDE
        if (name === 'Antigravity' && /Antigravity\s+IDE/i.test(candidate)) continue;
        if (candidate.toLowerCase().endsWith('.exe') && fs.existsSync(candidate)) {
          return candidate;
        }
        const exeName = name.endsWith('.exe') ? name : name + '.exe';
        const candidateExe = path.join(candidate, exeName);
        if (fs.existsSync(candidateExe)) {
          return candidateExe;
        }
      }
    } catch { /* Registry query may fail or have no matches */ }
  }
  return null;
}

function resolveDarwinBundle(candidate, defaultExeName) {
  let executable = defaultExeName;
  if (fs.existsSync(candidate)) {
    try {
      executable = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleExecutable', path.join(candidate, 'Contents/Info.plist')], { encoding: 'utf8', timeout: 3000 }).trim();
    } catch { /* Fallback to default */ }
  }
  return { appDir: candidate, appExe: path.join(candidate, 'Contents/MacOS', executable) };
}

function isExecutable(file) {
  if (!file || !path.isAbsolute(file)) return false;
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch { return false; }
}

// T3 Code selects a version by releaseId. Never scan inactive installs or change the pointer.
function activeT3Cli(home, arch) {
  const root = path.join(home, '.t3', 'tools', 'antigravity-acp', 'darwin-' + arch);
  try {
    const pointer = path.join(root, 'active.json');
    const stat = fs.lstatSync(pointer);
    if (!stat.isFile() || stat.size > 65536) return null;
    const { releaseId } = JSON.parse(fs.readFileSync(pointer, 'utf8'));
    if (typeof releaseId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(releaseId)) {
      return path.join(root, 'versions', releaseId, 'antigravity');
    }
  } catch { /* No active T3 Code installation. */ }
  return null;
}

function discoverCli(customPath = '', {
  home = os.homedir(), platform = process.platform, arch = process.arch, env = process.env,
  systemDirs = ['/opt/homebrew/bin', '/usr/local/bin']
} = {}) {
  const supported = platform === 'darwin';
  const explicit = customPath || env.EASYAG_CLI_EXE;
  const standard = path.join(home, '.local', 'bin', 'agy');
  const paths = [
    standard, path.join(home, '.agy', 'bin', 'agy'),
    path.join(home, 'Library', 'Application Support', 'Antigravity', 'bin', 'agy'),
    ...[...systemDirs, ...(env.PATH || '').split(':')].filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, 'agy'))
  ];
  const installed = explicit || (supported && paths.find(isExecutable));
  const fallback = !installed && supported && activeT3Cli(home, arch);
  const appExe = installed || (isExecutable(fallback) && fallback) || standard;
  const exists = supported && isExecutable(appExe);
  return {
    installSource: !exists ? null : explicit ? 'custom' : installed ? 'system' : 't3',
    id: 'cli', name: 'Antigravity CLI', label: 'CLI 版', fullName: 'Antigravity CLI',
    appDir: path.dirname(appExe), appExe, exists, isCustom: Boolean(customPath),
    capabilities: { cdp: false, metrics: false, i18n: false, cli: true, statusLine: true }
  };
}

// Match the executable, never argv or the parent application. T3 Code may
// change its active release while an older CLI is still running.
function createCliProcessProbe(verifyExecutable, {
  platform = process.platform, home = os.homedir(), arch = process.arch,
  uid = process.getuid?.(), execute = run, env = process.env, systemDirs
} = {}) {
  const verified = new Map();
  const t3Versions = path.join(home, '.t3', 'tools', 'antigravity-acp', 'darwin-' + arch, 'versions') + path.sep;
  function canonical(file) {
    try { return fs.realpathSync(file); } catch { return null; }
  }
  function fingerprint(file) {
    const { dev, ino, size, ctimeMs } = fs.statSync(file);
    return [dev, ino, size, ctimeMs].join(':');
  }
  return async (settings = {}, signal) => {
    if (platform !== 'darwin' || !Number.isSafeInteger(uid) || uid < 0 || typeof verifyExecutable !== 'function') {
      throw new Error('当前环境无法验证 CLI 进程');
    }
    // comm contains the executable path only. Use a fixed locale for lstart.
    const { stdout } = await execute('/bin/ps', ['-ww', '-U', String(uid), '-o', 'pid=,uid=,stat=,lstart=,comm='],
      { timeout: 4000, maxBuffer: 4 * 1024 * 1024, env: { LC_ALL: 'C' }, signal });
    const selected = discoverCli(settings.customCliPath, { platform, home, arch, env, systemDirs });
    const selectedPath = selected.exists && canonical(selected.appExe);
    const matches = new Map();
    for (const line of stdout.split(/\r?\n/)) {
      const row = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w+ +\w+ +\d+ +\d+:\d+:\d+ +\d{4})\s+(\/.+)$/);
      if (!row || Number(row[2]) !== uid || row[3].startsWith('Z')) continue;
      const executable = row[5];
      const known = executable === selected.appExe || executable === selectedPath;
      if (!known && !/\/(?:agy|antigravity|antigravity-cli)$/.test(executable)) continue;
      const file = canonical(executable);
      if (!file || !isExecutable(file)) continue;
      const pid = Number(row[1]);
      const startedAt = Date.parse(row[4]);
      if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isFinite(startedAt)) continue;
      const installSource = executable.startsWith(t3Versions) || file.startsWith(t3Versions)
        ? 't3' : file === selectedPath ? selected.installSource : 'other';
      if (!matches.has(file)) matches.set(file, []);
      matches.get(file).push({ pid, startedAt, installSource });
    }

    // Cache only while a binary is present and unchanged. A different program
    // with the same name must not mask a valid CLI running alongside it.
    for (const file of verified.keys()) if (!matches.has(file)) verified.delete(file);
    const processes = [];
    let selectedRejected = false;
    for (const [file, instances] of matches) {
      signal?.throwIfAborted();
      try {
        const identity = fingerprint(file);
        if (verified.get(file) !== identity) {
          if (await verifyExecutable(file) !== file || identity !== fingerprint(file)) throw new Error('CLI 已改变');
          signal?.throwIfAborted();
          verified.set(file, identity);
        }
        processes.push(...instances);
      } catch {
        verified.delete(file);
        if (file === selectedPath) selectedRejected = true;
      }
    }
    if (!processes.length && selectedRejected) throw new Error('无法验证所选 CLI');
    return processes.sort((a, b) => a.pid - b.pid);
  };
}

function discoverStandalone(customPath = '') {
  const profile = process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library/Application Support/Antigravity')
    : path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'Antigravity');
  const explicit = normalizePath(customPath || process.env.EASYAG_AG_EXE);
  if (explicit) {
    const exists = fs.existsSync(explicit);
    return {
      id: 'hub',
      name: 'Antigravity',
      label: '桌面版',
      fullName: 'Antigravity (桌面版)',
      appDir: path.dirname(explicit),
      appExe: explicit,
      appName: 'Antigravity',
      exists,
      isCustom: Boolean(customPath),
      profile,
      capabilities: { cdp: true, metrics: true }
    };
  }
  if (process.platform === 'darwin') {
    const candidates = ['/Applications/Antigravity.app', path.join(os.homedir(), 'Applications/Antigravity.app')];
    const bundle = candidates.find(candidate => fs.existsSync(candidate)) || candidates[0];
    const resolved = resolveDarwinBundle(bundle, 'Antigravity');
    return {
      id: 'hub',
      name: 'Antigravity',
      label: '桌面版',
      fullName: 'Antigravity (桌面版)',
      appDir: resolved.appDir,
      appExe: resolved.appExe,
      appName: 'Antigravity',
      exists: fs.existsSync(resolved.appExe),
      isCustom: false,
      profile,
      capabilities: { cdp: true, metrics: true }
    };
  }
  if (process.platform === 'win32') {
    const fromReg = findFromRegistry('Antigravity');
    const local = path.join(process.env.LOCALAPPDATA || '', 'Programs/antigravity/Antigravity.exe');
    const progFiles = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'antigravity/Antigravity.exe');
    const candidates = [fromReg, local, progFiles].filter(Boolean);
    const appExe = candidates.find(cand => fs.existsSync(cand)) || local;
    return {
      id: 'hub',
      name: 'Antigravity',
      label: '桌面版',
      fullName: 'Antigravity (桌面版)',
      appDir: path.dirname(appExe),
      appExe,
      appName: 'Antigravity',
      exists: fs.existsSync(appExe),
      isCustom: false,
      profile,
      capabilities: { cdp: true, metrics: true }
    };
  }
  const appExe = '/usr/bin/antigravity';
  return {
    id: 'hub',
    name: 'Antigravity',
    label: '桌面版',
    fullName: 'Antigravity (桌面版)',
    appDir: path.dirname(appExe),
    appExe,
    appName: 'Antigravity',
    exists: fs.existsSync(appExe),
    isCustom: false,
    profile,
    capabilities: { cdp: true, metrics: true }
  };
}

function discoverIde(customPath = '') {
  const profile = process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library/Application Support/Antigravity IDE')
    : path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'Antigravity IDE');
  const explicit = normalizePath(customPath || process.env.EASYAG_IDE_EXE);
  if (explicit) {
    const exists = fs.existsSync(explicit);
    return {
      id: 'ide',
      name: 'Antigravity IDE',
      label: 'IDE 版',
      fullName: 'Antigravity IDE (编辑器版)',
      appDir: path.dirname(explicit),
      appExe: explicit,
      appName: 'Antigravity IDE',
      exists,
      isCustom: Boolean(customPath),
      profile,
      capabilities: { cdp: true, metrics: true, i18n: false }
    };
  }
  if (process.platform === 'darwin') {
    const candidates = ['/Applications/Antigravity IDE.app', path.join(os.homedir(), 'Applications/Antigravity IDE.app')];
    const bundle = candidates.find(candidate => fs.existsSync(candidate)) || candidates[0];
    const resolved = resolveDarwinBundle(bundle, 'Antigravity IDE');
    return {
      id: 'ide',
      name: 'Antigravity IDE',
      label: 'IDE 版',
      fullName: 'Antigravity IDE (编辑器版)',
      appDir: resolved.appDir,
      appExe: resolved.appExe,
      appName: 'Antigravity IDE',
      exists: fs.existsSync(resolved.appExe),
      isCustom: false,
      profile,
      capabilities: { cdp: true, metrics: true, i18n: false }
    };
  }
  if (process.platform === 'win32') {
    const fromReg = findFromRegistry('Antigravity IDE');
    const local = path.join(process.env.LOCALAPPDATA || '', 'Programs/Antigravity IDE/Antigravity IDE.exe');
    const progFiles = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Antigravity IDE/Antigravity IDE.exe');
    const candidates = [fromReg, local, progFiles].filter(Boolean);
    const appExe = candidates.find(cand => fs.existsSync(cand)) || local;
    return {
      id: 'ide',
      name: 'Antigravity IDE',
      label: 'IDE 版',
      fullName: 'Antigravity IDE (编辑器版)',
      appDir: path.dirname(appExe),
      appExe,
      appName: 'Antigravity IDE',
      exists: fs.existsSync(appExe),
      isCustom: false,
      profile,
      capabilities: { cdp: true, metrics: true, i18n: false }
    };
  }
  const appExe = '/usr/bin/antigravity-ide';
  return {
    id: 'ide',
    name: 'Antigravity IDE',
    label: 'IDE 版',
    fullName: 'Antigravity IDE (编辑器版)',
    appDir: path.dirname(appExe),
    appExe,
    appName: 'Antigravity IDE',
    exists: fs.existsSync(appExe),
    isCustom: false,
    profile,
    capabilities: { cdp: true, metrics: true, i18n: false }
  };
}

function discoverDesktop(target = 'hub', settings = {}) {
  if (target === 'cli') return discoverCli(settings.customCliPath);
  const custom = target === 'ide' ? settings.customIdePath : settings.customHubPath;
  return target === 'ide' ? discoverIde(custom) : discoverStandalone(custom);
}

function discoverAllTargets(settings = {}) {
  return {
    hub: discoverStandalone(settings?.customHubPath),
    ide: discoverIde(settings?.customIdePath),
    ...(process.platform === 'darwin' ? { cli: discoverCli(settings?.customCliPath) } : {})
  };
}

function resolveTarget(preference = 'auto', settings = {}) {
  if (['hub', 'ide', 'cli'].includes(preference)) return discoverDesktop(preference, settings);
  const targets = discoverAllTargets(settings);
  // 'auto'
  if (targets.hub.exists && !targets.ide.exists) return targets.hub;
  if (targets.ide.exists && !targets.hub.exists) return targets.ide;
  if (targets.cli?.exists && !targets.hub.exists && !targets.ide.exists) return targets.cli;
  return targets.hub;
}

async function desktopRunning(target = 'hub', settings = {}, { list = listTargetProcesses, execute = run } = {}) {
  const targetInfo = target && typeof target === 'object'
    ? target
    : discoverDesktop(target, settings);
  if (targetInfo.id === 'cli') return false; // Managed only through the private terminal helper.
  try {
    // Match the installed executable instead of using `pgrep -f`: the manager
    // itself also contains "Antigravity" in its bundle path.
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const rows = await list(targetInfo, { execute, platform: process.platform });
      return rows.length > 0;
    }
    const processName = targetInfo.id === 'ide' ? 'Antigravity IDE' : 'Antigravity';
    const { stdout } = await execute('pgrep', ['-x', processName], { timeout: 4000 });
    return /^\d+/m.test(stdout);
  } catch { return false; }
}

async function detectRunningTarget(preferred = 'auto', settings = {}) {
  if (preferred === 'cli') return null;
  if (preferred === 'ide' || preferred === 'hub') {
    const target = discoverDesktop(preferred, settings);
    return target.exists && await desktopRunning(target, settings) ? target : null;
  }
  const targets = discoverAllTargets(settings);
  if (await desktopRunning(targets.hub, settings)) return targets.hub;
  if (await desktopRunning(targets.ide, settings)) return targets.ide;
  return null;
}

module.exports = {
  normalizePath,
  discoverCli,
  createCliProcessProbe,
  isExecutable,
  discoverStandalone,
  discoverIde,
  discoverDesktop,
  discoverAllTargets,
  resolveTarget,
  desktopRunning,
  detectRunningTarget
};
