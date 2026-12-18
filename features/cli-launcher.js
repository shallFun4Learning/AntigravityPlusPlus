const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { readJson, writeJson } = require('../core/storage');
const { proxyVariables } = require('./proxy');
const run = promisify(execFile);

// Check the executable itself, including when the configured path is a symlink.
// A filename or an installation pointer alone must not authorize a login check.
async function verifyCliExecutable(file) {
  if (process.platform !== 'darwin' || !file || !path.isAbsolute(file)) {
    throw new Error('请选择本机已安装的 Antigravity CLI 可执行文件。');
  }
  const requirement = 'identifier "cli" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists'
    + ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.O] = "Google LLC"';
  try {
    const executable = fs.realpathSync(file);
    if (!fs.statSync(executable).isFile()) throw new Error();
    fs.accessSync(executable, fs.constants.X_OK);
    await run('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, executable], { timeout: 5000 });
    return executable;
  } catch {
    throw new Error('无法验证 Antigravity CLI 的 Google 签名。请选择官方 CLI 可执行文件或指向它的符号链接。');
  }
}

function shellQuote(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function privateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (!stat.isDirectory() || (uid !== null && stat.uid !== uid)) throw new Error('CLI 管理目录无效，请检查目录及其归属');
  if (stat.mode & 0o077) fs.chmodSync(dir, 0o700);
  return dir;
}

function validateWorkingDirectory(cwd) {
  try {
    if (!path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error();
    fs.accessSync(cwd, fs.constants.X_OK | fs.constants.R_OK);
    return cwd;
  } catch { throw new Error('请选择可访问的 CLI 工作目录，或填写目录的绝对路径。'); }
}

function inspectWorkingDirectory(pathname) {
  try {
    return { path: validateWorkingDirectory(pathname), accessible: true };
  } catch {
    return { path: pathname, accessible: false };
  }
}

// Read-only discovery. T3 Code remains outside the launcher's management
// scope. Its worktree root is only offered when it already exists.
function cliWorkingDirectoryOptions({ home = os.homedir() } = {}) {
  return {
    system: inspectWorkingDirectory(home),
    t3: inspectWorkingDirectory(path.join(home, '.t3', 'worktrees'))
  };
}

function cliEnvironment(home, settings, base = process.env) {
  const env = { ...base };
  const proxy = proxyVariables(settings.port);
  // A Terminal login shell can export its own proxy or a different account.
  for (const key of Object.keys(env)) {
    if (Object.hasOwn(proxy, key.toUpperCase()) || /^(?:EASYAG_|AGY_ACP_|ANTIGRAVITY_OAUTH_|AGY_CLI_)/.test(key)) delete env[key];
  }
  for (const key of ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_GCA', 'NODE_OPTIONS', 'NODE_PATH', 'ANTIGRAVITY_API_KEY']) delete env[key];
  return {
    ...env, ...(settings.enableProxy ? proxy : {}),
    HOME: home, GEMINI_HOME: path.join(home, '.gemini'),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true'
  };
}

function cliArgs(settings) {
  if (!settings.enableCliStatusLine) return [];
  const command = [process.execPath, path.join(__dirname, 'cli-statusline.js')].map(shellQuote).join(' ');
  return ['--settings', JSON.stringify({ statusLine: { enabled: true, type: 'command', command } })];
}

function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function activeRunner(root) {
  const state = readJson(path.join(root, 'active.json'), null);
  if (!state || !/^[a-f0-9-]{36}$/.test(state.id)) return null;
  return isAlive(state.pid) || isAlive(state.child) ? state : null;
}

function removeIfPresent(file) {
  try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function runInTerminal(request) {
  const { id, executable, cwd, settings, home } = readJson(request);
  const root = path.dirname(request);
  const stateFile = path.join(root, 'active.json');
  const stopFile = path.join(root, id + '.stop');
  if (activeRunner(root)) throw new Error('CLI 已在运行');
  if (!/^[a-f0-9-]{36}$/.test(id) || path.basename(request) !== id + '.json') throw new Error('CLI 启动请求无效');
  removeIfPresent(stateFile);
  fs.writeFileSync(stateFile, JSON.stringify({ id, pid: process.pid }), { flag: 'wx', mode: 0o600 });
  // Only the foreground helper can signal its own child. The launcher never
  // sends a termination signal to a PID read from disk or matched by name.
  const child = spawn(executable, cliArgs(settings), {
    cwd, env: cliEnvironment(home, settings), stdio: 'inherit'
  });
  let watcher;
  child.once('spawn', () => {
    try { writeJson(stateFile, { id, pid: process.pid, child: child.pid }); }
    catch { child.kill('SIGTERM'); return; }
    watcher = setInterval(() => {
      if (!fs.existsSync(stopFile)) return;
      removeIfPresent(stopFile);
      if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    }, 150);
  });
  child.on('error', () => {
    process.stderr.write('Antigravity CLI 启动或退出失败，请检查路径和权限。\n');
    process.exitCode = 1;
  });
  process.on('SIGINT', () => {});
  child.once('close', code => {
    clearInterval(watcher);
    // During the startup handshake, an early exit should fail promptly.
    removeIfPresent(request);
    if (readJson(stateFile, null)?.id === id) removeIfPresent(stateFile);
    removeIfPresent(stopFile);
    process.exitCode = code || process.exitCode || 0;
  });
}

function createCliLauncher(dataDir, {
  platform = process.platform, home = os.homedir(), timeoutMs = 12000,
  verifyExecutable = verifyCliExecutable,
  open = file => run('/usr/bin/open', ['-b', 'com.apple.Terminal', file], { timeout: 5000 })
} = {}) {
  const root = path.join(dataDir, '.antigravitypp-cli');
  let launching = false;
  function ensureReady(settings) {
    if (platform !== 'darwin') throw new Error('CLI 启动暂仅支持 macOS');
    privateDirectory(root);
    const cwd = settings.cliWorkingDirectory || privateDirectory(path.join(root, 'workspace'));
    return validateWorkingDirectory(cwd);
  }
  return {
    root, home, ensureReady, verifyExecutable,
    running: () => Boolean(activeRunner(root)),
    async launch(target, settings) {
      const cwd = ensureReady(settings);
      if (launching || activeRunner(root)) throw new Error('本启动器的 CLI 已在运行');
      const id = randomUUID();
      const command = path.join(root, id + '.command');
      const request = path.join(root, id + '.json');
      launching = true;
      try {
        const executable = await verifyExecutable(target.appExe);
        const { port, enableProxy, enableCliStatusLine } = settings;
        writeJson(request, { id, cwd, home, executable, settings: { port, enableProxy, enableCliStatusLine } });
        const args = [process.execPath, __filename, request].map(shellQuote).join(' ');
        fs.writeFileSync(command, '#!/bin/sh\nunset NODE_OPTIONS NODE_PATH\nexec ' + args + '\n', { mode: 0o700, flag: 'wx' });
        try { await open(command); } catch { throw new Error('无法打开 macOS 终端，请检查终端和文件权限'); }
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const state = activeRunner(root);
          if (!fs.existsSync(request)) throw new Error('CLI 启动后立即退出，请查看终端中的提示');
          if (state?.id === id && state.child) {
            await delay(300);
            if (activeRunner(root)?.id !== id) throw new Error('CLI 启动后立即退出，请查看终端中的提示');
            return { pid: state.child };
          }
          await delay(100);
        }
        throw new Error('未收到 CLI 启动确认，请检查终端窗口和可执行文件');
      } finally {
        launching = false;
        removeIfPresent(request);
        removeIfPresent(command);
      }
    },
    async stop({ cancelled = () => false } = {}) {
      const state = activeRunner(root);
      if (!state) return { ok: true };
      if (cancelled() || !isAlive(state.pid)) return { ok: false };
      const stopFile = path.join(root, state.id + '.stop');
      fs.writeFileSync(stopFile, '', { mode: 0o600, flag: 'wx' });
      try {
        const deadline = Date.now() + 5000;
        while (!cancelled() && Date.now() < deadline) {
          if (!activeRunner(root)) return { ok: true };
          await delay(100);
        }
        return { ok: false };
      } finally { removeIfPresent(stopFile); }
    }
  };
}

if (require.main === module) {
  try { runInTerminal(process.argv[2]); }
  catch { process.stderr.write('CLI 启动请求已失效，请在 Antigravity++ 中重试。\n'); process.exitCode = 1; }
}

module.exports = {
  createCliLauncher, cliEnvironment, cliArgs, verifyCliExecutable,
  validateWorkingDirectory, cliWorkingDirectoryOptions
};
