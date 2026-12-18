const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { accountPayload, parseCredentialPayload } = require('./antigravity-credentials');
const { cliEnvironment } = require('./cli-launcher');
const run = promisify(execFile);

// Never fall back to the desktop database, the shared keychain or another
// application's profile. A read-only import must not create an empty profile.
function tokenFile(home, create = false) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  let dir = home;
  for (const name of ['.gemini', 'antigravity-cli']) {
    dir = path.join(dir, name);
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || (uid !== null && stat.uid !== uid) || (stat.mode & 0o022))) {
      throw new Error('Antigravity CLI 凭据目录无效，请检查路径及归属。');
    }
  }
  const file = path.join(dir, 'antigravity-oauth-token');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || (uid !== null && stat.uid !== uid) || stat.size > 1024 * 1024)) {
    throw new Error('Antigravity CLI 登录文件无效。');
  }
  return file;
}

function replaceToken(file, bytes) {
  if (!bytes) return removeIfPresent(file);
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function removeIfPresent(file) {
  try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function readToken(file) {
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function createCliAccounts(launcher, execute = run) {
  function read() {
    const bytes = readToken(tokenFile(launcher.home));
    const credential = parseCredentialPayload(bytes?.toString('utf8'), 'Antigravity CLI 标准凭据目录');
    if (!credential?.email) throw new Error('未找到带邮箱的 CLI 文件凭据。请通过 Antigravity++ 启动 CLI 并登录，再导入当前登录。');
    return credential;
  }

  // login --status reads $HOME/.gemini on CLI 1.5.x even with GEMINI_HOME.
  // Never return the command's raw output or include it in errors.
  async function check(executable, home, settings, expected) {
    let result;
    try {
      result = await execute(executable, ['login', '--status'], {
        cwd: home, env: cliEnvironment(home, settings, {
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin', NO_COLOR: '1', TMPDIR: home === launcher.home ? process.env.TMPDIR : home
        }), timeout: 15000, maxBuffer: 65536
      });
    } catch (error) {
      if (error.killed || error.code === 'ETIMEDOUT') throw new Error('CLI 登录检查超时，请检查代理或网络。');
      throw new Error('CLI 未能验证登录，请检查网络或在 CLI 中重新授权。');
    }
    const output = [result.stdout, result.stderr].join('\n').replace(/\x1b\[[\d;]*m/g, '');
    const reported = output.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/ig) || [];
    const bytes = readToken(tokenFile(home));
    const credential = parseCredentialPayload(bytes?.toString('utf8'), '');
    if (!credential || [credential.email, ...reported].some(email => email && email.toLowerCase() !== expected.toLowerCase())) {
      throw new Error('CLI 返回的登录账号与所选账号不一致，请在终端中核对。');
    }
    // The file is the selected profile. Only an explicit CLI status response
    // can confirm the email. A successful status without an email is usable,
    // but must not be presented as an email-verified switch.
    return { bytes, emailVerified: reported.length > 0 };
  }

  async function prepare({ targetInfo, settings, account, secrets }) {
    launcher.ensureReady(settings);
    const executable = await launcher.verifyExecutable(targetInfo.appExe);
    tokenFile(launcher.home); // Reject unsafe destinations before stopping a session.
    const checkHome = fs.mkdtempSync(path.join(launcher.root, 'check-'));
    try {
      replaceToken(tokenFile(checkHome, true), JSON.stringify(accountPayload(account, secrets)));
      const { bytes } = await check(executable, checkHome, settings, account.email);
      return {
        activate() {
          if (launcher.running()) throw new Error('请先退出 Antigravity++ 启动的 CLI 会话。');
          const destination = tokenFile(launcher.home, true);
          const previous = readToken(destination);
          replaceToken(destination, bytes);
          return () => {
            if (launcher.running() || !readToken(tokenFile(launcher.home))?.equals(bytes)) {
              throw new Error('CLI 仍在运行或凭据已被其他进程改动，已停止自动恢复。');
            }
            replaceToken(destination, previous);
          };
        },
        async confirm() {
          if (!launcher.running()) throw new Error('CLI 会话已退出，无法核实登录账号。');
          const { emailVerified } = await check(executable, launcher.home, settings, account.email);
          return emailVerified;
        }
      };
    } finally {
      fs.rmSync(checkHome, { recursive: true, force: true });
    }
  }

  return { prepare, read };
}

module.exports = { createCliAccounts };
