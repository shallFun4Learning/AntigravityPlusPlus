const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { summarizeMetadata } = require('./context-monitor');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch {}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function defaultConversationsDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
}

function conversationDbPath(conversationId, conversationsDir = defaultConversationsDir()) {
  if (typeof conversationId !== 'string') return null;
  const normalized = conversationId.trim();
  if (!GUID.test(normalized)) return null;
  return path.join(conversationsDir, `${normalized}.db`);
}

function readVarint(buffer, position, end) {
  let value = 0n;
  let shift = 0n;
  while (position < end) {
    const byte = buffer[position++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, position };
    shift += 7n;
    if (shift > 70n) return null;
  }
  return null;
}

function eachField(buffer, start, end, onField) {
  let position = start;
  while (position < end) {
    const tag = readVarint(buffer, position, end);
    if (!tag) return false;
    position = tag.position;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (wire === 0) {
      const value = readVarint(buffer, position, end);
      if (!value) return false;
      position = value.position;
      onField(field, wire, value.value, 0, 0);
    } else if (wire === 1) {
      if (position + 8 > end) return false;
      position += 8;
    } else if (wire === 2) {
      const length = readVarint(buffer, position, end);
      if (!length) return false;
      position = length.position;
      const size = Number(length.value);
      if (!Number.isSafeInteger(size) || size < 0 || position + size > end) return false;
      onField(field, wire, null, position, position + size);
      position += size;
    } else if (wire === 5) {
      if (position + 4 > end) return false;
      position += 4;
    } else {
      return false;
    }
  }
  return true;
}

function toSafeInt(value) {
  return value !== null && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

function readShortUtf8(buffer, start, end, max = 120) {
  if (end <= start || end - start > max * 4) return '';
  return Buffer.from(buffer.buffer, buffer.byteOffset + start, end - start)
    .toString('utf8')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, max);
}

function decodeDuration(buffer, start, end) {
  let seconds = 0;
  let nanos = 0;
  let seen = false;
  eachField(buffer, start, end, (field, wire, value) => {
    if (wire !== 0) return;
    if (field === 1) {
      const number = toSafeInt(value);
      if (number !== null) { seconds = number; seen = true; }
    } else if (field === 2) {
      const number = toSafeInt(value);
      if (number !== null) { nanos = number; seen = true; }
    }
  });
  return seen ? { seconds, nanos } : undefined;
}

function decodeGenMetadata(buffer) {
  if (!(buffer instanceof Uint8Array) || !buffer.length) return {};
  const result = {};
  const chatModel = {};
  let hasChatModel = false;

  eachField(buffer, 0, buffer.length, (field, wire, _value, start, end) => {
    if (wire !== 2) return;
    if (field === 4) {
      const executionId = readShortUtf8(buffer, start, end, 64);
      if (executionId) result.executionId = executionId;
      return;
    }
    if (field !== 1) return;
    hasChatModel = true;
    eachField(buffer, start, end, (chatField, chatWire, _chatValue, chatStart, chatEnd) => {
      if (chatWire !== 2) return;
      if (chatField === 4) {
        const usage = chatModel.usage || {};
        eachField(buffer, chatStart, chatEnd, (usageField, usageWire, usageValue, usageStart, usageEnd) => {
          if (usageWire === 0) {
            if (usageField === 3) usage.outputTokens = toSafeInt(usageValue);
            else if (usageField === 9) usage.thinkingOutputTokens = toSafeInt(usageValue);
            else if (usageField === 10) usage.responseOutputTokens = toSafeInt(usageValue);
          } else if (usageWire === 2 && usageField === 7) {
            const messageId = readShortUtf8(buffer, usageStart, usageEnd, 128);
            if (messageId) usage.messageId = messageId;
          }
        });
        if (Object.keys(usage).length) chatModel.usage = usage;
      } else if (chatField === 9) {
        eachField(buffer, chatStart, chatEnd, (metadataField, metadataWire, _metadataValue, metadataStart, metadataEnd) => {
          if (metadataWire !== 2 || metadataField !== 10) return;
          const context = chatModel.chatStartMetadata?.contextWindowMetadata || {};
          eachField(buffer, metadataStart, metadataEnd, (contextField, contextWire, contextValue) => {
            if (contextWire !== 0) return;
            if (contextField === 1) context.estimatedTokensUsed = toSafeInt(contextValue);
            else if (contextField === 4) context.maxContextTokens = toSafeInt(contextValue);
          });
          if (Object.keys(context).length) chatModel.chatStartMetadata = { contextWindowMetadata: context };
        });
      } else if (chatField === 11) {
        const duration = decodeDuration(buffer, chatStart, chatEnd);
        if (duration) chatModel.streamingDuration = duration;
      } else if (chatField === 12) {
        const timeToFirstToken = decodeDuration(buffer, chatStart, chatEnd);
        if (timeToFirstToken) chatModel.timeToFirstToken = timeToFirstToken;
      } else if (chatField === 19) {
        const responseModel = readShortUtf8(buffer, chatStart, chatEnd, 120);
        if (responseModel) chatModel.responseModel = responseModel;
      } else if (chatField === 21) {
        const modelDisplayName = readShortUtf8(buffer, chatStart, chatEnd, 120);
        if (modelDisplayName) chatModel.modelDisplayName = modelDisplayName;
      }
    });
  });

  if (hasChatModel) result.chatModel = chatModel;
  return result;
}

async function statOptional(filePath) {
  try {
    return await fs.promises.stat(filePath);
  } catch {
    return null;
  }
}

class ConversationDbContext {
  constructor({
    conversationsDir = defaultConversationsDir(),
    maxCacheEntries = 8,
    maxRows = 32,
    fallback = null,
    database = DatabaseSync
  } = {}) {
    this.conversationsDir = conversationsDir;
    this.maxCacheEntries = maxCacheEntries;
    this.maxRows = maxRows;
    this.fallback = fallback;
    this.database = database;
    this.cache = new Map();
  }

  async sample(conversationId) {
    const file = conversationDbPath(conversationId, this.conversationsDir);
    if (!file || typeof this.database !== 'function') {
      return this.fallback ? this.fallback.sample(conversationId) : null;
    }
    const dbStat = await statOptional(file);
    if (!dbStat) return this.fallback ? this.fallback.sample(conversationId) : null;
    const walStat = await statOptional(`${file}-wal`);
    const version = `${dbStat.size}:${dbStat.mtimeMs}|${walStat ? `${walStat.size}:${walStat.mtimeMs}` : '0:0'}`;

    if (this.cache.has(file)) {
      const cached = this.cache.get(file);
      if (cached.version === version) {
        this.cache.delete(file);
        this.cache.set(file, cached);
        if (cached.summary) {
          return {
            conversationId,
            state: 'live',
            source: 'conversation-db',
            sampledAt: Date.now(),
            context: cached.summary.context ? { ...cached.summary.context } : null,
            speed: cached.summary.speed ? { ...cached.summary.speed } : null
          };
        }
        return this.fallback ? this.fallback.sample(conversationId) : null;
      }
    }

    let rows;
    let database = null;
    try {
      database = new this.database(file, { readOnly: true, timeout: 500 });
      rows = database.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT ?').all(this.maxRows);
    } catch {
      return this.fallback ? this.fallback.sample(conversationId) : null;
    } finally {
      try { database?.close?.(); } catch {}
    }

    const items = rows.reverse().map(row => decodeGenMetadata(row?.data));
    const summarized = summarizeMetadata(items);
    const summary = (summarized.context || summarized.speed) ? summarized : null;

    this.cache.delete(file);
    this.cache.set(file, { version, summary });
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      this.cache.delete(oldest);
    }

    if (summary) {
      return {
        conversationId,
        state: 'live',
        source: 'conversation-db',
        sampledAt: Date.now(),
        context: summary.context ? { ...summary.context } : null,
        speed: summary.speed ? { ...summary.speed } : null
      };
    }
    return this.fallback ? this.fallback.sample(conversationId) : null;
  }

  reset() {
    this.cache.clear();
    this.fallback?.reset?.();
  }
}

module.exports = {
  GUID,
  defaultConversationsDir,
  conversationDbPath,
  decodeGenMetadata,
  ConversationDbContext
};
