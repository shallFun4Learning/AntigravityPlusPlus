const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');

async function browseCliPath(folder) {
  if (process.platform !== 'darwin') throw new Error('CLI 暂仅支持 macOS');
  const chooser = folder
    ? 'choose folder with prompt "选择 CLI 工作目录"'
    : 'choose file with prompt "选择已安装的 Antigravity CLI" with invisibles';
  const script = ['try', 'return POSIX path of (' + chooser + ')', 'on error number -128', 'return ""', 'end try'];
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-e', script.join('\n')], { timeout: 120000 });
    return stdout.trim() || null;
  } catch {
    throw new Error('无法打开系统选择窗口，请手动输入完整路径。');
  }
}

function browseExecutable({ title = '选择 Antigravity 可执行文件 (.exe)' } = {}) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise(resolve => {
    const escapedTitle = title.replace(/'/g, "''");
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.OpenFileDialog',
      `$d.Title = '${escapedTitle}'`,
      "$d.Filter = '可执行文件 (*.exe)|*.exe|所有文件 (*.*)|*.*'",
      '$d.RestoreDirectory = $true',
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {',
      '  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '  [Console]::WriteLine($d.FileName)',
      '}'
    ].join('; ');

    const child = spawn('powershell.exe', ['-NoProfile', '-Command', psScript], {
      windowsHide: false,
      stdio: ['ignore', 'pipe', 'ignore']
    });

    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('close', () => {
      const selected = output.trim();
      resolve(selected && fs.existsSync(selected) ? selected : null);
    });
    child.on('error', () => resolve(null));
  });
}

function createHost({ native, testMode, events }) {
  function send(command) {
    if (!native || testMode) return;
    process.stdout.write(JSON.stringify(command) + '\n');
  }
  function open(file, { text = false } = {}) {
    if (testMode) return;
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
    const args = process.platform === 'darwin' && text ? ['-t', file] : [file];
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', error => events.log('SYSTEM', '打开失败: ' + error.message, 'tag-warn'));
    child.unref();
  }
  return {
    open,
    browseCliPath: testMode ? async () => null : browseCliPath,
    browseExecutable: testMode ? async () => null : browseExecutable,
    hide: () => send({ cmd: 'hide_easyag' }),
    show: () => send({ cmd: 'popup' }),
    setTheme: value => send({ cmd: 'theme', value }),
    dispose() {}
  };
}

module.exports = { createHost, browseExecutable };
