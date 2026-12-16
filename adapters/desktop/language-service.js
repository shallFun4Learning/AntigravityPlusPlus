const fs = require('node:fs/promises');
const http = require('node:http');
const { discoverProcesses, serverFromDiscovery, serverFromDaemon, logPaths } = require('./language-service-discovery');

const METHODS = new Set([
  'GetUserStatus',
  'RetrieveUserQuotaSummary',
  'GetCascadeTrajectory',
  'GetCascadeTrajectoryGeneratorMetadata'
]);
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNSUPPORTED_RPC = new Set([404, 405, 501]);
const MAX_COMPACTION_BYTES = 2 * 1024 * 1024;

function usageEnvelope(conversationId) {
  const payload = Buffer.from(JSON.stringify({
    conversationId, initialStepsPageBounds: { startIndex: 0, endIndex: 1 },
    trajectoryVerbosity: 1, disableRehydration: true
  }));
  const header = Buffer.alloc(5);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

async function readUsageFrame(response, id) {
  if (response.statusCode !== 200) return null;
  const buffer = Buffer.allocUnsafe(MAX_COMPACTION_BYTES);
  let size = 0, offset = 0;
  for await (const chunk of response) {
    if (size + chunk.length > buffer.length) return null;
    size += chunk.copy(buffer, size);
    while (size - offset >= 5) {
      if (buffer[offset] !== 0) return null;
      const length = buffer.readUInt32BE(offset + 1);
      const end = offset + 5 + length;
      if (!length || end > buffer.length) return null;
      if (end > size) break;
      const frame = JSON.parse(buffer.toString('utf8', offset + 5, end));
      offset = end;
      const update = frame?.update ?? frame;
      const ids = [update?.conversationId, frame?.conversationId, update?.cascadeId, frame?.cascadeId];
      if (ids.some(value => value != null && String(value).toLowerCase() !== id.toLowerCase())) return null;
      if (/RUNNING|IN_PROGRESS/i.test(update?.status ?? frame?.status)) return null;
      const used = (update?.contextWindowUsage ?? frame?.contextWindowUsage)?.estimatedTokensUsed;
      if (used != null) {
        const number = typeof used === 'string' && /^\d+$/.test(used) ? Number(used) : used;
        return Number.isSafeInteger(number) && number > 0 ? number : null;
      }
    }
  }
  return null;
}

function hasUserIdentity(result) {
  return typeof result?.userStatus?.email === 'string' && result.userStatus.email.trim();
}

async function readLogTail(file) {
  const handle = await fs.open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    const buffer = Buffer.alloc(Math.min(size, 512 * 1024));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await handle.close(); }
}

function redactedTokenError() {
  return Object.assign(new Error('AG 2.34+ 已隐藏命令行令牌'), { code: 'CSRF_TOKEN_REDACTED' });
}

// Only explicitly allowed read RPCs. No raw service data is returned to a renderer.
class LanguageService {
  constructor({ profile, target = 'hub', parentPid, processes = discoverProcesses, readLog = readLogTail,
    readDaemon = serverFromDaemon, transport = http.request } = {}) {
    Object.assign(this, { profile, target, parentPid, processes, readLog, readDaemon, transport });
    this.requests = new Set();
    this.generation = 0;
    this.csrfRedactedUntil = 0;
    this.supportsIncrementalMetadata = true;
  }

  async probeReadOnlyServers(row, csrf, ports, generation) {
    const candidates = [];
    for (const port of [...new Set(ports)].slice(0, 16)) {
      if (generation !== this.generation) throw new Error('采集已取消');
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      const candidate = { pid: row.pid, port, csrf };
      try {
        const result = await this.request(candidate, 'GetUserStatus', {}, AbortSignal.timeout(2500));
        if (hasUserIdentity(result)) candidates.push(candidate);
      } catch { /* Only the PID-owned HTTP port speaks the read-only service. */ }
    }
    return candidates;
  }

  async discover() {
    if (this.server && Date.now() - this.discoveredAt < 15000) return this.server;
    if (Date.now() < this.csrfRedactedUntil) throw redactedTokenError();
    if (this.discovering) return this.discovering;
    const generation = this.generation;
    const task = (async () => {
      const rows = await this.processes({ target: this.target, parentPid: this.parentPid });
      if (generation !== this.generation) throw new Error('采集已取消');
      let server;
      const singleCsrf = rows.length === 1
        ? rows[0].command?.match(/--csrf_token(?:=|\s+)"?([^\s"]+)/)?.[1]
        : null;
      const missingCsrf = rows.length === 1
        && typeof rows[0].command === 'string'
        && Boolean(rows[0].command.trim())
        && !singleCsrf;
      if (this.target === 'ide') {
        if (rows.length !== 1) throw new Error('等待唯一的 IDE 对话后台');
        if (missingCsrf) {
          this.csrfRedactedUntil = Date.now() + 60000;
          throw redactedTokenError();
        }
        const row = rows[0];
        const csrf = singleCsrf;
        const candidates = csrf ? await this.probeReadOnlyServers(row, csrf, row.ports, generation) : [];
        if (candidates.length === 1) server = candidates[0];
      } else if (rows.length === 1) {
        const row = rows[0];
        const csrf = singleCsrf;
        if (csrf) {
          const hintedPorts = [];
          for (const file of logPaths(this.profile)) {
            try {
              const hinted = serverFromDiscovery(await this.readLog(file, 'utf8'), rows);
              hintedPorts.push(hinted.port);
            } catch { /* Logs are only a hint; port probing below remains authoritative. */ }
          }
          const candidates = await this.probeReadOnlyServers(row, csrf, [...hintedPorts, ...row.ports], generation);
          if (candidates.length === 1) server = candidates[0];
        } else {
          const daemon = await this.readDaemon(row);
          if (daemon?.pid === row.pid && row.ports.has(daemon.port)) {
            [server] = await this.probeReadOnlyServers(row, daemon.csrf, [daemon.port], generation);
          }
          if (!server && missingCsrf) {
            this.csrfRedactedUntil = Date.now() + 60000;
            throw redactedTokenError();
          }
        }
      }
      if (!server) throw new Error(rows.length > 1 ? '多个 AG 后台，暂不采集' : '等待 AG 本地统计接口');
      if (generation !== this.generation) throw new Error('采集已取消');
      this.server = server;
      this.discoveredAt = Date.now();
      return server;
    })();
    this.discovering = task;
    try { return await task; } finally { if (this.discovering === task) this.discovering = null; }
  }

  async call(method, body = {}, signal) {
    if (!METHODS.has(method)) throw new Error('不支持的统计接口');
    const generation = this.generation;
    const server = await this.discover();
    if (signal?.aborted || generation !== this.generation) throw new Error('采集已取消');
    try {
      return await this.request(server, method, body, signal);
    } catch (error) {
      if (generation === this.generation && !UNSUPPORTED_RPC.has(error?.statusCode)) this.server = null;
      throw error;
    }
  }

  request(server, method, body, signal) {
    const stream = method === 'StreamAgentStateUpdates';
    const steps = method === 'GetCascadeTrajectorySteps';
    if (!METHODS.has(method) && !steps && !stream) return Promise.reject(new Error('不支持的统计接口'));
    return new Promise((resolve, reject) => {
      const data = stream ? usageEnvelope(body.conversationId) : JSON.stringify(body);
      const request = this.transport({ hostname: '127.0.0.1', port: server.port, method: 'POST',
        path: '/exa.language_server_pb.LanguageServerService/' + method, signal,
        headers: { 'Content-Type': stream ? 'application/connect+json' : 'application/json', 'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': server.csrf, 'Content-Length': Buffer.byteLength(data) }
      }, response => {
        if (stream) {
          readUsageFrame(response, body.conversationId).catch(() => null)
            .finally(() => response.destroy()).then(resolve);
          return;
        }
        let size = 0;
        const chunks = [];
        response.on('data', chunk => {
          size += chunk.length;
          if (size > (steps ? MAX_COMPACTION_BYTES : 64 * 1024 * 1024)) request.destroy(new Error('统计数据过大'));
          else chunks.push(chunk);
        });
        response.on('error', () => reject(new Error('统计连接中断')));
        response.on('aborted', () => reject(new Error('统计连接中断')));
        response.on('end', () => {
          if (response.statusCode !== 200) {
            const error = Object.assign(new Error('当前 AG 统计接口不可用'), { statusCode: response.statusCode });
            if (response.statusCode === 404 && response.headers['content-type']?.startsWith('application/json')) {
              try { error.connectNotFound = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.code === 'not_found'; }
              catch {}
            }
            return reject(error);
          }
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { reject(new Error('AG 统计数据无法解析')); }
        });
      });
      this.requests.add(request);
      request.on('close', () => this.requests.delete(request));
      request.on('error', () => reject(new Error('AG 统计采集暂不可用')));
      request.setTimeout(8000, () => request.destroy(new Error('统计连接超时')));
      request.end(data);
    });
  }

  async compactionMarker(id, stepOffset, signal) {
    if (!this.server || this.target !== 'hub' || !GUID.test(id) || !Number.isSafeInteger(stepOffset) || stepOffset < 0) return null;
    const page = await this.request(this.server, 'GetCascadeTrajectorySteps', {
      cascadeId: id, stepOffset, trajectoryVerbosity: 3
    }, AbortSignal.any([signal, AbortSignal.timeout(1500)]));
    const steps = page?.steps;
    if (!Array.isArray(steps) || !steps.length || /RUNNING|IN_PROGRESS/i.test(page.status)) return null;
    if (page.cascadeId != null && String(page.cascadeId).toLowerCase() !== id.toLowerCase()) return null;
    if (page.numTotalSteps != null && Number(page.numTotalSteps) !== stepOffset + steps.length) return null;
    const type = step => String(step?.type || '').replace(/^CORTEX_STEP_TYPE_/, '');
    const last = steps.at(-1);
    const checkpoint = type(last) === 'CHECKPOINT';
    const explicit = ['COMPACTION', 'CONTEXT_COMPACTION'].includes(type(checkpoint ? steps.at(-2) : last));
    if (!explicit && !checkpoint) return null;
    if (last.metadata?.startedAt && !last.metadata.completedAt) return null;
    const position = steps.length - (explicit && checkpoint ? 2 : 1);
    const metadata = steps[position].metadata;
    const time = Date.parse(metadata?.completedAt ?? metadata?.createdAt);
    return { index: stepOffset + position, explicit, time: Number.isFinite(time) ? time : null };
  }

  async contextWindowUsage(id, signal) {
    if (!this.server || this.target !== 'hub' || !GUID.test(id)) return null;
    return this.request(this.server, 'StreamAgentStateUpdates', { conversationId: id },
      AbortSignal.any([signal, AbortSignal.timeout(2000)]));
  }

  async metadata(id, signal, { offset = 0 } = {}) {
    if (!GUID.test(id)) throw new Error('无效的对话 ID');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000) throw new Error('统计样本范围不支持');
    const items = [];
    let total = null;
    let cursor = offset;
    for (let pageIndex = 0; pageIndex < 64; pageIndex++) {
      let page;
      try {
        page = await this.call('GetCascadeTrajectoryGeneratorMetadata', {
          cascadeId: id, generatorMetadataOffset: cursor
        }, signal);
      } catch (error) {
        if (pageIndex === 0 && offset === 0 && UNSUPPORTED_RPC.has(error?.statusCode) && !error.connectNotFound) {
          return this.legacyMetadata(id, signal);
        }
        throw error;
      }
      if (!page || typeof page !== 'object' || Array.isArray(page)) throw new Error('统计分页不完整');
      const pageId = page.cascadeId ?? page.trajectory?.cascadeId;
      if (pageId != null && (typeof pageId !== 'string' || pageId.toLowerCase() !== id.toLowerCase())) {
        throw new Error('对话统计不匹配');
      }
      if (page.numTotalGeneratorMetadata != null) total = Number(page.numTotalGeneratorMetadata);
      if (total !== null && (!Number.isSafeInteger(total) || total < 0 || total > 10000)) {
        throw new Error('统计样本范围不支持');
      }
      if (total !== null && total < offset) return { items: [], truncated: true, total };
      const entries = page.generatorMetadata ?? page.generatorMetadatas ?? [];
      if (!Array.isArray(entries) || cursor + entries.length > (total ?? 10000)) throw new Error('统计分页不完整');
      items.push(...entries);
      cursor += entries.length;
      if (cursor === total || (!entries.length && total === null)) {
        return offset > 0 ? { items, truncated: false, total } : items;
      }
      if (!entries.length) throw new Error('统计分页不完整');
    }
    throw new Error('统计分页超过上限');
  }

  async legacyMetadata(id, signal) {
    let first = await this.call('GetCascadeTrajectory', { cascadeId: id, trajectoryVerbosity: 2 }, signal);
    if (first.trajectory?.cascadeId?.toLowerCase() !== id.toLowerCase()) throw new Error('对话统计不匹配');
    const items = first.trajectory.generatorMetadata || [];
    const total = Number(first.numTotalGeneratorMetadata ?? items.length);
    first = null;
    if (!Array.isArray(items) || !Number.isSafeInteger(total) || total < items.length || total > 10000) throw new Error('统计样本范围不支持');
    // Discard steps/body immediately. Never persist trajectories or enumerate conversations.
    let pages = 0;
    while (items.length < total) {
      if (++pages > 32) throw new Error('统计分页超过上限');
      const page = await this.call('GetCascadeTrajectoryGeneratorMetadata', { cascadeId: id, generatorMetadataOffset: items.length }, signal);
      const entries = page.generatorMetadata || page.generatorMetadatas;
      if (!Array.isArray(entries) || !entries.length || items.length + entries.length > total) throw new Error('统计分页不完整');
      items.push(...entries);
    }
    return items;
  }

  reset() {
    this.generation++;
    this.server = null;
    this.discovering = null;
    this.csrfRedactedUntil = 0;
    for (const request of this.requests) request.destroy();
    this.requests.clear();
  }
}

module.exports = { LanguageService, GUID };
