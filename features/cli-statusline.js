// The official statusLine command receives one JSON object on stdin. Do not log
// the payload: it also contains the email, transcript path and conversation title.
const { familyForModel, normalizeBucket } = require('./quota-monitor');

function label(value) {
  if (typeof value !== 'string' || value.includes('@')) return '';
  return value.replace(/[^\p{L}\p{N} ._()+-]/gu, '').trim().slice(0, 36);
}

function percentage(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return null;
  if (value > 0 && value < 1) return '<1%';
  return Math.round(value) + '%';
}

function resetText(bucket, now) {
  const seconds = bucket.reset_in_seconds;
  const left = Number.isFinite(seconds) ? seconds : (Date.parse(bucket.reset_time) - now) / 1000;
  if (!Number.isFinite(left) || left <= 0) return '';
  const minutes = Math.ceil(left / 60);
  if (minutes >= 1440) return Math.floor(minutes / 1440) + 'd' + Math.floor(minutes % 1440 / 60) + 'h';
  if (minutes >= 60) return Math.floor(minutes / 60) + 'h' + minutes % 60 + 'm';
  return minutes + 'm';
}

function formatStatusLine(input, { color = false, now = Date.now() } = {}) {
  const fallback = 'CLI · 状态不可用';
  const model = label(input?.model?.display_name) || label(input?.model?.id);
  const family = familyForModel(input?.model?.id) || familyForModel(model);
  const width = Number.isInteger(input?.terminal_width) ? input.terminal_width : 100;
  const paint = (n, s) => color ? '\x1b[' + n + 'm' + s + '\x1b[0m' : s;
  const parts = [];
  const used = percentage(input?.context_window?.used_percentage);
  if (used !== null) parts.push(paint(36, '上下文 ' + used));
  const quotas = [];
  for (const [id, data] of Object.entries(input?.quota || {})) {
    if (!data || typeof data !== 'object') continue;
    const bucketFamily = familyForModel(id);
    if (family && bucketFamily && bucketFamily !== family) continue;
    const bucket = normalizeBucket({ id, remainingFraction: data.remaining_fraction });
    const window = bucket.window === 'weekly' ? '周' : bucket.window;
    const name = window && (family || !bucketFamily) ? window : label(id);
    if (!name) continue;
    const amount = data.remaining_amount;
    const value = data.disabled === true ? '停用'
      : bucket.remainingFraction !== null ? percentage(bucket.remainingFraction * 100)
        : Number.isFinite(amount) && amount >= 0 ? String(amount) : '—';
    const reset = data.disabled === true ? '' : resetText(data, now);
    const order = window === '5h' ? 0 : window ? 1 : 2;
    quotas.push({ order, text: name + ' ' + value + (reset && width >= 80 ? ' ↻' + reset : '') });
  }
  for (const { text } of quotas.sort((a, b) => a.order - b.order).slice(0, 4)) parts.push(paint(32, text));
  if (model && (width >= 64 || !parts.length)) parts.unshift(model);
  return parts.join(' · ') || fallback;
}

if (require.main === module) {
  let body = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { if (body.length <= 256 * 1024) body += chunk; });
  process.stdin.on('end', () => {
    let data;
    try { if (body.length <= 256 * 1024) data = JSON.parse(body); } catch {}
    process.stdout.write(formatStatusLine(data, { color: !process.env.NO_COLOR }) + '\n');
  });
}

module.exports = { formatStatusLine };
