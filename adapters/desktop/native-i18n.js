const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const OFFICIAL_LOCALE = 'zh-CN';

// These profiles describe the official language service shipped by Antigravity.
// The Chinese JSON itself stays inside the signed application and is never copied
// into Antigravity++.
const OFFICIAL_PROFILES = Object.freeze([
  Object.freeze({
    version: '2.41.2',
    archiveSHA256: 'e15441600d9bcd1e4237c83eed0981a77425f7ff1a51335685e08fb82e8bfe63',
    scriptSHA256: '2247c7df07f9863acd02d892f42d6f7510dca8bd547743c2d544a5f427185565',
    scriptBytes: 14952541,
    initializer: 'dRe({enabled:MQe(T,()=>Y.then(vb=>vb.storageService)),appConfigLocale:window.__APP_CONFIG__?.locale||void 0})',
    functionName: 'dRe'
  }),
  Object.freeze({
    version: '2.42.0',
    archiveSHA256: 'bbf8e02cfd449ce29ea0f3276dfc536150321ea5c385bf1d95a436a464961d05',
    scriptSHA256: '99440909c1456a2bfd01f9c5afd20f7df7e9cef1efe98c496e40aa7a5e3990d2',
    scriptBytes: 15497402,
    initializer: 'x7e({enabled:b7e(U,aa),storageService:aa(),appConfigLocale:window.__APP_CONFIG__?.locale||void 0})',
    functionName: 'x7e'
  })
]);

const SCRIPT_HEADERS_TO_DROP = /^(content-encoding|content-length|transfer-encoding|etag|last-modified|cache-control|age|expires|content-md5|content-range|digest|connection|accept-ranges)$/i;
const SCRIPT_HEADERS_TO_REJECT = /^(set-cookie2?|location|content-digest|signature|signature-input)$/i;
const BRIDGE_CHECK = 'window === window.top && typeof window.electronNative?.minimize === "function" && typeof window.extensions?.sendAuthorities === "function"';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function appAsarPath(appExe) {
  if (typeof appExe !== 'string' || !path.isAbsolute(appExe)) return null;
  return path.resolve(path.dirname(appExe), '..', 'Resources', 'app.asar');
}

function readAppArchiveHash(appExe) {
  const archive = appAsarPath(appExe);
  if (!archive || !fs.existsSync(archive)) return { archive, hash: null };
  const hash = crypto.createHash('sha256');
  const input = fs.readFileSync(archive);
  hash.update(input);
  return { archive, hash: hash.digest('hex') };
}

function findProfileByArchiveHash(hash, profiles = OFFICIAL_PROFILES) {
  return profiles.find(profile => profile.archiveSHA256 === hash) || null;
}

function inspectOfficialTarget(target, { platform = process.platform, profiles = OFFICIAL_PROFILES } = {}) {
  if (platform !== 'darwin') return { state: 'unsupported', error: '官方内置中文包目前仅适用于 macOS' };
  if (!target || target.id !== 'hub') return { state: 'unsupported', error: '官方内置中文包仅适用于 Antigravity 桌面版' };
  const result = readAppArchiveHash(target.appExe);
  if (!result.archive || !result.hash) {
    return { state: 'unsupported', error: '未找到 Antigravity.app 的官方资源包' };
  }
  const profile = findProfileByArchiveHash(result.hash, profiles);
  if (!profile) {
    return { state: 'fallback', archive: result.archive, archiveSHA256: result.hash,
      error: '当前 Antigravity 版本尚未适配官方内置中文包' };
  }
  return { state: 'supported', archive: result.archive, archiveSHA256: result.hash, profile };
}

function transformOfficialScript(input, profile) {
  if (!profile || !Buffer.isBuffer(input)) return null;
  if (input.length !== profile.scriptBytes || sha256(input) !== profile.scriptSHA256) return null;
  if (!/^[a-zA-Z_$][\w$]*$/.test(profile.functionName)
    || !profile.initializer.startsWith(profile.functionName + '({enabled:')) return null;
  const first = input.indexOf(Buffer.from(profile.initializer));
  if (first < 0 || input.lastIndexOf(Buffer.from(profile.initializer)) !== first) return null;
  const replacement = Buffer.from(`${profile.functionName}({enabled:true,appConfigLocale:${JSON.stringify(OFFICIAL_LOCALE)}})`);
  return Buffer.concat([input.subarray(0, first), replacement,
    input.subarray(first + Buffer.byteLength(profile.initializer))]);
}

function originOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && parsed.port
      && !parsed.username && !parsed.password && url.startsWith(parsed.origin + '/')) return parsed.origin;
  } catch {}
  return null;
}

function scriptPath(profile) {
  return `/main.js?v=${profile.scriptSHA256.slice(0, 8)}`;
}

function eligibleResponse(params, profile) {
  if (!profile || params?.resourceType !== 'Script' || params?.request?.method !== 'GET'
    || params.responseStatusCode !== 200 || params.responseErrorReason || !params.frameId) return null;
  const origin = originOf(params.request.url);
  return origin && params.request.url === origin + scriptPath(profile) ? origin : null;
}

function localScriptHeaders(headers = []) {
  if (!Array.isArray(headers) || headers.some(header => SCRIPT_HEADERS_TO_REJECT.test(header?.name || ''))) return null;
  if (!headers.some(header => /^content-type$/i.test(header?.name || '')
    && /^(application|text)\/(java|ecma)script\b/i.test(header?.value || ''))) return null;
  return [...headers.filter(header => !SCRIPT_HEADERS_TO_DROP.test(header?.name || '')),
    { name: 'Cache-Control', value: 'no-store' }];
}

module.exports = {
  OFFICIAL_LOCALE,
  OFFICIAL_PROFILES,
  BRIDGE_CHECK,
  appAsarPath,
  sha256,
  readAppArchiveHash,
  findProfileByArchiveHash,
  inspectOfficialTarget,
  transformOfficialScript,
  originOf,
  scriptPath,
  eligibleResponse,
  localScriptHeaders
};
