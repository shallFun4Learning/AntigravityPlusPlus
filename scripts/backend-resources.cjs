const fs = require('node:fs');
const path = require('node:path');

function removeAppleDouble(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.name.startsWith('._')) {
      fs.rmSync(full, { recursive: true, force: true });
    } else if (entry.isDirectory()) {
      removeAppleDouble(full);
    }
  }
}

/** Explicit runtime resources for the standalone base; includes package.json for version comparison during hot updates. */
function copyBackendResources(root, destination) {
  fs.mkdirSync(destination, { recursive: true });
  for (const name of ['server.js', 'index.html', 'package.json', 'LICENSE', 'THIRD-PARTY-NOTICES.md', 'dicts', 'core', 'features', 'adapters', 'desktop', 'ui']) {
    fs.cpSync(path.join(root, name), path.join(destination, name), { recursive: true });
  }
  fs.mkdirSync(path.join(destination, 'assets'), { recursive: true });
  for (const name of fs.readdirSync(path.join(root, 'assets'))) {
    if (/\.(?:png|ico|svg|webp)$/i.test(name)) fs.copyFileSync(path.join(root, 'assets', name), path.join(destination, 'assets', name));
  }
  fs.cpSync(path.dirname(require.resolve('ws/package.json')), path.join(destination, 'node_modules/ws'), { recursive: true });
  removeAppleDouble(destination);
}

module.exports = { copyBackendResources, removeAppleDouble };
