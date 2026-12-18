const test = require('node:test');
const assert = require('node:assert/strict');
const { installContextWidget } = require('../features/context-widget');
const { parseQuotaSummary, parseLegacyStatus } = require('../features/quota-monitor');
const { rendererSource, disposeSource } = require('../adapters/desktop/renderer');
const vm = require('node:vm');
const id = '11111111-1111-1111-1111-111111111111';
const nextId = '22222222-2222-2222-2222-222222222222';

function fixture(options = { context: true, quota: true }) {
  class Element {
    constructor(rect = { left: 110, right: 210, top: 150, bottom: 178, width: 100, height: 28 }) {
      this.rect = rect; this.style = {}; this.dataset = {}; this.attrs = {}; this.events = {}; this.hidden = false;
      this.isConnected = true; this.scrollWidth = 90;
      this.children = [];
    }
    addEventListener(type, callback) { this.events[type] = callback; }
    removeEventListener(type) { delete this.events[type]; }
    setAttribute(key, value) { this.attrs[key] = value; if (key === 'hidden') this.hidden = true; }
    getAttribute(key) { return this.attrs[key] ?? null; }
    appendChild(child) { this.children.push(child); child.parentElement = this; return child; }
    get firstChild() { return this.children[0] || null; }
    insertBefore(child, next) {
      if (!next) return this.appendChild(child);
      this.children.splice(this.children.indexOf(next), 0, child); child.parentElement = this; return child;
    }
    set innerHTML(_) { throw new Error('TrustedHTML required'); }
    hasAttribute(key) { return key in this.attrs; }
    matches() { return this.open === true; }
    showPopover() { this.open = true; }
    hidePopover() { this.open = false; }
    closest() { return null; }
    getClientRects() { return [this.rect]; }
    getBoundingClientRect() { return this.rect; }
    contains(element) { return this.children?.includes(element) || this === element; }
    querySelectorAll() { return []; }
    remove() {
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this);
      this.isConnected = false;
    }
    focus() { this.focused = true; }
    attachShadow() {
      this.shadow = new Element();
      this.shadow.activeElement = null;
      this.shadow.getElementById = key => {
        const queue = [...this.shadow.children];
        while (queue.length) { const node = queue.pop(); if (node.attrs.id === key) return node; queue.push(...node.children); }
      };
      return this.shadow;
    }
  }
  const editor = new Element({ left: 0, right: 500, top: 50, bottom: 130, width: 500, height: 80 });
  const row = new Element({ left: 0, right: 500, top: 150, bottom: 180, width: 500, height: 30 });
  const container = new Element({ left: 0, right: 500, top: 50, bottom: 180, width: 500, height: 130 });
  const anchor = new Element({ left: 0, right: 100, top: 150, bottom: 178, width: 100, height: 28 });
  anchor.textContent = 'Gemini 4 Argon';
  anchor.parentElement = row; row.parentElement = container;
  container.children = [editor, row]; row.children = [anchor];
  let mounted, anchors = [anchor], editors = [editor];
  row.insertBefore = node => { mounted = node; node.isConnected = true; node.parentElement = row; };
  const doc = new Element();
  doc.documentElement = new Element(); doc.body = new Element(); doc.hidden = false;
  doc.querySelectorAll = selector => selector.includes('contenteditable') ? editors : anchors;
  doc.createElement = () => new Element();
  doc.createElementNS = () => new Element();
  doc.createTextNode = value => Object.assign(new Element(), { textContent: value });
  const timers = new Map(), frames = new Map(), sent = [];
  let clock = Date.now();
  let sequence = 0;
  class Observer { observe() {} disconnect() { this.disconnected = true; } }
  const win = new Element();
  Object.assign(win, { location: { pathname: '/c/' + id }, innerWidth: 900, innerHeight: 700,
    getComputedStyle: () => ({ display: 'flex', flexDirection: 'row', position: 'relative', visibility: 'visible' }),
    MutationObserver: Observer, ResizeObserver: Observer,
    setInterval(callback) { const key = ++sequence; timers.set(key, callback); return key; },
    clearInterval(key) { timers.delete(key); }, requestAnimationFrame(callback) { const key = ++sequence; frames.set(key, callback); return key; },
    cancelAnimationFrame(key) { frames.delete(key); },
    setTimeout(callback) { const key = ++sequence; timers.set(key, () => { timers.delete(key); callback(); }); return key; },
    clearTimeout(key) { timers.delete(key); },
    __easyagNow: () => clock
  });
  return { win, doc, timers, frames, sent, row, anchor,
    get node() { return mounted; }, get shadow() { return mounted?.shadow; }, editor,
    tick() { for (const callback of timers.values()) callback(); },
    advance(milliseconds) { clock += milliseconds; },
    setAnchors(value) { anchors = value; }, setEditors(value) { editors = value; },
    setModel(value) { anchor.textContent = value; },
    install(next = options, binding, readId) { installContextWidget(win, doc, next, event => sent.push(event), readId, binding); },
    receiveQuota(sample) { win.__easyagContext.receive(sent.findLast(event => event.type === 'quota-metrics').requestId, sample); }
  };
}

const result = (conversationId = id) => ({ conversationId, state: 'live', sampledAt: Date.now(),
  context: { usedTokens: 40000, maxTokens: 100000, usedFraction: .4, model: 'Model <not html>', endpointModel: 'gemini-3.8-flash-k' },
  speed: { tokensPerSecond: 50, ttftSeconds: .5, basis: 'response', shortSample: false, model: 'Model <not html>', endpointModel: 'gemini-3.8-flash-k' } });
const quotaResult = (groups, conversationId = id) => ({
  ...result(conversationId),
  quota: parseQuotaSummary({ groups }) || { state: 'unavailable', groups: [] }
});
const allText = node => [
  typeof node?.textContent === 'string' ? node.textContent : '',
  ...(node?.children || []).map(allText)
].join('');

test('side composers cannot take the main rings or change their model, even when listed first', () => {
  for (const marker of ['[data-side-panel-composer]', '[data-testid="side-question-tab-content"]',
    '[data-testid="side-question-tab-composer"]', '[data-testid="side-question-panel"]', '[data-testid="subagent-tab-composer"]']) {
    const f = fixture(), side = fixture();
    side.setModel('Claude Sonnet');
    for (const element of [side.anchor, side.editor]) {
      element.closest = selector => selector.split(',').includes(marker) ? side.row : null;
    }
    f.setAnchors([side.anchor, f.anchor]);
    f.setEditors([side.editor, f.editor]);
    f.install();
    assert.ok(f.node?.isConnected, marker);
    assert.equal(side.node, undefined);
    f.receiveQuota(quotaResult([{ displayName: 'Gemini 4 Argon', buckets: [{ window: '5h', remainingFraction: .73 }] }]));
    assert.equal(f.shadow.getElementById('quota-value').textContent, '73');
    f.setEditors([side.editor]);
    f.setAnchors([side.anchor]);
    f.tick();
    assert.equal(f.node.isConnected, false);
    assert.equal(side.node, undefined, 'the remaining side composer must not display the main data');
    f.win.__easyagContext.dispose();
  }
});

test('a verified conversation view wins over an unmarked extra composer, while true ties stay untouched', () => {
  const f = fixture(), other = fixture();
  f.setAnchors([other.anchor, f.anchor]);
  f.setEditors([other.editor, f.editor]);
  f.install();
  assert.equal(f.node, undefined);
  assert.equal(other.node, undefined);
  assert.deepEqual(f.sent, []);
  const view = {};
  for (const element of [f.anchor, f.editor]) {
    element.closest = selector => selector === '[data-testid="conversation-view"]' ? view : null;
  }
  f.tick();
  assert.ok(f.node?.isConnected);
  assert.equal(other.node, undefined);
  assert.equal(f.sent[0].conversationId, id);
  f.win.__easyagContext.dispose();
});

test('layout skips document-wide control scans and ignores message-only changes', () => {
  const f = fixture();
  const querySelectorAll = f.doc.querySelectorAll;
  f.doc.querySelectorAll = selector => {
    assert.doesNotMatch(selector, /^button,input/, 'Old conversation controls must not be scanned');
    return querySelectorAll(selector);
  };
  let mutate;
  f.win.MutationObserver = class {
    constructor(callback) { mutate = callback; }
    observe() {}
    disconnect() {}
  };
  const message = { nodeType: 1, closest: () => message };
  f.install();
  mutate([{ target: message }]);
  assert.equal(f.frames.size, 0);
  mutate([{ target: f.row }]);
  assert.equal(f.frames.size, 1);
  const overlay = { closest: () => overlay };
  f.doc.elementFromPoint = () => overlay;
  f.tick();
  assert.equal(f.node.hidden, true, 'Floating native controls still take priority');
  f.doc.elementFromPoint = () => f.node;
  f.tick();
  assert.equal(f.node.hidden, false);
  f.win.__easyagContext.dispose();
});

test('widget has a compact context marker; speed appears only in closable details', () => {
  const f = fixture(); f.install();
  assert.deepEqual(f.sent.map(request => request.type), ['context-metrics', 'quota-metrics']);
  f.win.__easyagContext.receive(f.sent[0].requestId, result());
  const trigger = f.shadow.getElementById('trigger'), card = f.shadow.getElementById('details');
  assert.equal(f.shadow.getElementById('context-value').textContent, '40');
  assert.ok(Number(f.shadow.getElementById('context-fill').style.strokeDashoffset) > 0);
  assert.match(trigger.attrs['aria-label'], /40%/);
  assert.doesNotMatch(f.shadow.getElementById('context-value').textContent, /tok\/s|上下文/);
  assert.equal(f.shadow.getElementById('speed').textContent, '50.0 tok/s');
  assert.equal(f.shadow.getElementById('model').textContent, 'Model <not html>', 'Model names stay text, not HTML');
  assert.equal(f.shadow.getElementById('endpoint').textContent, 'gemini-3.8-flash-k');
  assert.match(trigger.title, /gemini-3.8-flash-k/);
  trigger.events.click(); assert.equal(card.hidden, false); assert.equal(card.open, true);
  f.shadow.getElementById('close').events.click(); assert.equal(card.hidden, true);
  trigger.events.click(); assert.equal(card.hidden, false, 'Can reopen after closing');
  f.doc.events.keydown({ key: 'Escape' }); assert.equal(card.hidden, true);
  trigger.events.click(); f.doc.events.pointerdown({ composedPath: () => [] }); assert.equal(card.hidden, true);
  f.win.__easyagContext.dispose();
});

test('a compaction retry alone refreshes context and labels the new estimate', () => {
  const widget = fixture();
  widget.install();
  widget.win.__easyagContext.receive(widget.sent[0].requestId, { ...result(), retryAfterMs: 3000 });
  widget.advance(2999); widget.tick();
  assert.equal(widget.sent.length, 2);
  widget.advance(1); widget.tick();
  assert.equal(widget.sent.length, 3);
  assert.equal(widget.sent[2].type, 'context-metrics');
  const sample = result();
  Object.assign(sample.context, { usedTokens: 8000, usedFraction: .08, postCompactionEstimated: true });
  widget.win.__easyagContext.receive(widget.sent[2].requestId, sample);
  assert.equal(widget.shadow.getElementById('context-value').textContent, '8');
  assert.match(widget.shadow.getElementById('trigger').title, /压缩后估算 8%/);
  assert.match(widget.shadow.getElementById('updated').textContent, /压缩后估算/);
  widget.advance(15000); widget.tick();
  assert.equal(widget.sent.length, 3);
  widget.shadow.getElementById('trigger').events.click();
  assert.deepEqual(widget.sent.slice(3).map(event => event.type), ['context-metrics']);
});

test('navigation clears the prior context and ignores a late response from another conversation', () => {
  const f = fixture({ context: true }); f.install();
  const old = f.sent[0];
  f.win.location.pathname = '/c/' + nextId; f.tick();
  assert.equal(f.sent.length, 2);
  f.win.__easyagContext.receive(old.requestId, result());
  assert.equal(f.shadow.getElementById('context-value').textContent, '—');
  f.win.__easyagContext.receive(f.sent[1].requestId, result(nextId));
  assert.equal(f.shadow.getElementById('context-value').textContent, '40');
  f.win.__easyagContext.dispose();
});

test('new conversation keeps the indicators visible until a conversation exists', () => {
  const f = fixture();
  f.win.location.pathname = '/';
  f.install();
  assert.ok(f.node, 'The model and quota indicators should mount on the new-conversation page');
  assert.equal(f.sent.length, 1, 'Quota statistics can load before a conversation exists');
  assert.equal(f.sent[0].type, 'quota-metrics');
  assert.equal(f.shadow.getElementById('context-value').textContent, '—');
  assert.equal(f.shadow.getElementById('quota-trigger').dataset.state, 'unknown');
  assert.match(f.shadow.getElementById('updated').textContent, /打开对话/);
  f.win.location.pathname = '/c/' + id;
  f.tick();
  assert.equal(f.sent.length, 2, 'Entering a conversation starts the context statistics flow');
  f.win.__easyagContext.dispose();
});

test('each toggle controls only its own marker, details and sampling, including on a new conversation', () => {
  for (const context of [false, true]) for (const quota of [false, true]) {
    const f = fixture({ context, quota });
    let route = null;
    f.install({ context, quota }, 'test-binding', () => {
      assert.ok(context, 'quota alone must not inspect the current conversation');
      return route;
    });
    assert.deepEqual(f.sent.map(event => event.type), quota ? ['quota-metrics'] : []);
    assert.equal(Boolean(f.shadow?.getElementById('details')), context);
    assert.equal(Boolean(f.shadow?.getElementById('trigger')), context);
    assert.equal(Boolean(f.shadow?.getElementById('quota-details')), quota);
    assert.equal(Boolean(f.shadow?.getElementById('quota-trigger')), quota);
    route = id;
    f.tick();
    assert.deepEqual(f.sent.map(event => event.type),
      [...(quota ? ['quota-metrics'] : []), ...(context ? ['context-metrics'] : [])]);
    for (const event of f.sent) {
      if (event.type === 'quota-metrics') assert.equal(event.conversationId, undefined);
      if (event.type === 'context-metrics') assert.equal(event.forceQuota, undefined);
    }
    f.win.__easyagContext?.dispose();
  }
});

test('turning context off during a pending read preserves an open quota card and its sample', () => {
  const f = fixture();
  f.install({ context: true, quota: true }, 'session');
  const slowContext = f.sent.find(event => event.type === 'context-metrics');
  const quota = f.shadow.getElementById('quota-trigger');
  f.receiveQuota(quotaResult([{ id: 'gemini', displayName: 'Gemini 4 Argon', buckets: [{ window: '5h', remainingFraction: .25 }] }], null));
  quota.events.click();
  f.install({ context: false, quota: true }, 'session');
  assert.equal(f.shadow.getElementById('quota-trigger'), quota);
  assert.equal(f.shadow.getElementById('quota-details').open, true);
  assert.equal(f.shadow.getElementById('quota-5h-fill').attrs['stroke-dashoffset'], '75');
  f.win.__easyagContext.receive(slowContext.requestId, result());
  assert.equal(f.shadow.getElementById('trigger'), undefined);
  assert.equal(f.sent.filter(event => event.type === 'quota-metrics').length, 1);
  f.win.__easyagContext.dispose();
});

test('unsupported/narrow layouts stay untouched and disabling removes timers and listeners', () => {
  const f = fixture(); f.setAnchors([]); f.install();
  assert.equal(f.node, undefined); assert.equal(f.sent.length, 0);
  f.install({}); assert.equal(f.timers.size, 0); assert.equal(f.win.__easyagContext, undefined);
  const narrow = fixture(); narrow.row.rect.right = 150; narrow.row.rect.width = 150;
  narrow.install(); assert.equal(narrow.node.hidden, true); assert.equal(narrow.sent.length, 0);
  narrow.install({}); assert.equal(narrow.node.isConnected, false);
  assert.equal(narrow.timers.size, 0); assert.equal(narrow.frames.size, 0);
  assert.equal(narrow.doc.events.keydown, undefined);
});

test('reinjection disposes the previous widget and pending work rather than stacking it', () => {
  const f = fixture(); f.install(); const old = f.win.__easyagContext, oldNode = f.node;
  f.install(); assert.equal(oldNode.isConnected, false); assert.equal(f.timers.size, 1);
  old.receive('1', result()); assert.equal(f.shadow.getElementById('context-value').textContent, '—');
  f.win.__easyagContext.dispose();
});

test('serialized renderer and cleanup are valid JavaScript', () => {
  new vm.Script(rendererSource({}, { enableI18n: false, enableContextMonitor: true }, '__binding'));
  new vm.Script(disposeSource);
  assert.match(disposeSource, /__easyagContext.*dispose/);
});

test('a full context fills the circle and unknown capacity never invents a percentage', () => {
  const f = fixture(); f.install();
  const sample = result(); sample.context.usedFraction = 1.2;
  f.win.__easyagContext.receive(f.sent[0].requestId, sample);
  assert.equal(f.shadow.getElementById('context-fill').style.strokeDashoffset, '0');
  assert.equal(f.shadow.getElementById('context-value').textContent, '120');
  assert.equal(f.shadow.getElementById('trigger').dataset.tone, 'high');
  f.win.location.pathname = '/c/' + nextId; f.tick();
  const unknown = result(nextId); unknown.context.maxTokens = null; unknown.context.usedFraction = null;
  f.win.__easyagContext.receive(f.sent.at(-1).requestId, unknown);
  assert.equal(f.shadow.getElementById('context-value').textContent, '—');
  assert.equal(f.shadow.getElementById('context-fill').style.strokeDashoffset, '62.832');
  f.win.__easyagContext.dispose();
});

test('local transcript samples show token counts and estimated capacity without inventing speed', () => {
  const f = fixture(); f.install();
  const sample = result();
  sample.source = 'transcript';
  sample.context = {
    usedTokens: 477000,
    maxTokens: 512000,
    maxTokensEstimated: true,
    usedFraction: null,
    cacheReadTokens: 400000,
    outputTokens: 350,
    model: '',
    endpointModel: 'gemini-4-neon-xhigh'
  };
  sample.speed = null;
  f.win.__easyagContext.receive(f.sent[0].requestId, sample);
  assert.equal(f.shadow.getElementById('context-value').textContent, '477K');
  assert.match(f.shadow.getElementById('usage').textContent, /477K \/ ~512K tokens（参考） · 缓存 400K/);
  assert.equal(f.shadow.getElementById('speed').textContent, '暂不支持');
  assert.match(f.shadow.getElementById('updated').textContent, /transcript\.jsonl/);
  f.win.__easyagContext.dispose();
});

test('endpoint model does not leak across a model switch when new endpoint is pending', () => {
  const f = fixture(); f.install();
  f.win.__easyagContext.receive(f.sent[0].requestId, {
    conversationId: id,
    state: 'live',
    sampledAt: Date.now(),
    context: { usedTokens: 10, maxTokens: 100, usedFraction: .1, model: 'Claude Sonnet', endpointModel: null },
    speed: { tokensPerSecond: 40, ttftSeconds: .4, basis: 'response', shortSample: false, model: 'Gemini 3.8 Flash', endpointModel: 'gemini-3.8-flash-k' }
  });
  assert.equal(f.shadow.getElementById('endpoint').textContent, '—');
  f.win.__easyagContext.dispose();
});

test('upper 5h and lower weekly arcs update independently, in either bucket order', () => {
  const widget = fixture({ quota: true });
  widget.install();
  const send = buckets => widget.receiveQuota(quotaResult([{ displayName: 'Gemini 4 Argon', buckets }]));
  const short = { window: '5h', remainingFraction: .82 };
  const week = { window: 'weekly', remainingFraction: .34 };
  send([week, short]);
  const button = widget.shadow.getElementById('quota-trigger');
  const upper = widget.shadow.getElementById('quota-5h-fill');
  const lower = widget.shadow.getElementById('quota-weekly-fill');
  assert.equal(button.dataset.mode, 'split');
  assert.equal(upper.attrs['stroke-dashoffset'], '18');
  assert.equal(lower.attrs['stroke-dashoffset'], '66');
  assert.match(button.title, /5 小时额度剩余 82%.*周额度剩余 34%/);
  const percentage = widget.shadow.getElementById('quota-value');
  assert.equal(percentage.textContent, '34');
  widget.advance(60000); widget.tick();
  send([{ ...short, remainingFraction: 1 }, { ...week, disabled: true }]);
  assert.equal(upper.attrs['stroke-dashoffset'], '0');
  assert.equal(lower.parentElement.attrs['data-state'], 'disabled');
  assert.equal(percentage.textContent, '100');
  assert.match(button.attrs['aria-label'], /100%.*周额度已停用/);
  widget.advance(60000); widget.tick();
  send([{ ...short, remainingFraction: 0 }, week, { window: 'daily', remainingFraction: .01 }]);
  assert.equal(upper.parentElement.attrs['data-state'], 'empty');
  assert.equal(percentage.textContent, '0');
  assert.equal(lower.attrs['stroke-dashoffset'], '66');
  assert.match(button.title, /5 小时额度剩余 0%.*周额度剩余 34%/);
  widget.win.__easyagContext.dispose();
});

test('legacy model-level quota remains a single ring with no invented periods', () => {
  const widget = fixture({ quota: true });
  widget.install();
  widget.receiveQuota({ quota: parseLegacyStatus({ userStatus: { cascadeModelConfigData: {
    clientModelConfigs: [{ label: 'Gemini 4 Argon', quotaInfo: { remainingFraction: .46 } }]
  } } }) });
  const button = widget.shadow.getElementById('quota-trigger');
  assert.equal(button.dataset.mode, 'legacy');
  assert.equal(widget.shadow.getElementById('quota-value').textContent, '46');
  assert.equal(widget.shadow.getElementById('quota-legacy-fill').attrs['stroke-dashoffset'], '54');
  assert.match(button.title, /模型总额度剩余 46%/);
  assert.doesNotMatch(button.title, /5 小时|周额度/);
  widget.win.__easyagContext.dispose();
});

test('model usage ring selects the exact model and shows official-style quota windows', () => {
  const f = fixture(); f.install();
  const groups = [
    {
      id: 'gemini-models', displayName: 'Gemini Models', family: 'gemini',
      modelKeys: ['Gemini 4 Argon'],
      buckets: [
        { id: 'weekly', displayName: 'Weekly limit', remainingFraction: .81, resetAt: '2030-01-02T00:00:00Z' },
        { id: '5h', displayName: '5h limit', remainingFraction: .52, resetAt: '2030-01-01T05:00:00Z' }
      ]
    },
    {
      id: 'gemini-argon', displayName: 'Gemini 4 Argon', family: 'gemini',
      modelKeys: ['gemini-4-argon'],
      buckets: [{ id: 'weekly', displayName: 'Weekly limit', remainingFraction: .67 }]
    },
    {
      id: 'claude-gpt', displayName: 'Claude and GPT models', family: 'claude-gpt',
      buckets: [{ id: '5h', displayName: '5h limit', remainingFraction: .44 }]
    }
  ];
  f.receiveQuota(quotaResult(groups));
  const quotaButton = f.shadow.getElementById('quota-trigger');
  const quotaCard = f.shadow.getElementById('quota-details');
  const quotaBody = f.shadow.getElementById('quota-body');
  assert.equal(quotaButton.dataset.state, 'live');
  assert.match(quotaButton.attrs['aria-label'], /67%/);
  assert.equal(f.shadow.getElementById('quota-weekly-fill').attrs['stroke-dashoffset'], '33');
  assert.equal(f.shadow.getElementById('quota-value').textContent, '67');
  assert.equal(f.shadow.getElementById('quota-5h').attrs['data-state'], 'unknown');
  assert.match(quotaButton.title, /5 小时额度暂不可用.*周额度剩余 67%/);
  assert.match(f.shadow.getElementById('quota-trigger').attrs.class, /quota-indicator/);
  assert.match(allText(quotaBody), /Gemini 4 Argon/);
  assert.match(allText(quotaBody), /Weekly limit/);
  assert.match(allText(quotaBody), /5h limit/);
  quotaButton.events.click();
  assert.equal(quotaCard.hidden, false);
  assert.equal(quotaCard.open, true);
  assert.equal(f.shadow.getElementById('details').hidden, true, 'Quota details are mutually exclusive with context details');
  f.shadow.getElementById('quota-close').events.click();
  assert.equal(quotaCard.hidden, true);
  quotaButton.events.click();
  f.doc.events.pointerdown({ composedPath: () => [] });
  assert.equal(quotaCard.hidden, true);
  f.win.__easyagContext.dispose();
});

test('a model change cannot inherit the quota of a different model in the same family', () => {
  const widget = fixture({ quota: true });
  widget.install();
  widget.receiveQuota(quotaResult([{ displayName: 'Gemini 4 Argon', buckets: [{ window: '5h', remainingFraction: .6 }] }]));
  const button = widget.shadow.getElementById('quota-trigger');
  assert.match(button.title, /60%/);
  widget.setModel('Gemini 2.5 Pro');
  widget.tick();
  assert.equal(button.dataset.state, 'unknown');
  assert.doesNotMatch(button.title, /60%/);
  widget.win.__easyagContext.dispose();
});

test('model usage ring falls back to a shared family quota and keeps unknown distinct from zero', () => {
  const f = fixture(); f.setModel('Gemini 2.5 Pro'); f.install();
  const shared = {
    id: 'gemini-models', displayName: 'Gemini Models', family: 'gemini',
    buckets: [{ id: 'weekly', displayName: 'Weekly limit', remainingFraction: .73 }]
  };
  f.receiveQuota(quotaResult([shared]));
  const quotaButton = f.shadow.getElementById('quota-trigger');
  assert.match(quotaButton.attrs['aria-label'], /73%/);
  assert.equal(quotaButton.dataset.state, 'live');
  f.win.location.pathname = '/c/' + nextId; f.advance(60000); f.tick();
  const unknown = quotaResult([{
    id: 'gemini-unknown', displayName: 'Gemini 2.5 Pro', family: 'gemini',
    buckets: [{ id: 'weekly', displayName: 'Weekly limit', remainingFraction: null }]
  }], nextId);
  f.receiveQuota(unknown);
  assert.equal(quotaButton.dataset.state, 'unknown');
  assert.match(quotaButton.attrs['aria-label'], /不可用/);
  assert.equal(f.shadow.getElementById('quota-weekly').attrs['data-state'], 'unknown');
  assert.equal(f.shadow.getElementById('quota-value').textContent, '—');
  assert.equal(f.shadow.getElementById('quota-weekly-fill').attrs['stroke-dashoffset'], '100');
  f.win.location.pathname = '/c/' + id; f.advance(60000); f.tick();
  const zero = quotaResult([{
    id: 'gemini-zero', displayName: 'Gemini 2.5 Pro', family: 'gemini',
    buckets: [{ id: 'weekly', displayName: 'Weekly limit', remainingFraction: 0 }]
  }]);
  f.receiveQuota(zero);
  assert.equal(quotaButton.dataset.state, 'live');
  assert.equal(f.shadow.getElementById('quota-weekly').attrs['data-state'], 'empty');
  assert.match(quotaButton.attrs['aria-label'], /0%/);
  f.win.__easyagContext.dispose();
});

test('model usage ring shows a sub-percent exhausted quota as zero', () => {
  const f = fixture(); f.install();
  f.receiveQuota(quotaResult([{
    id: 'gemini-argon',
    displayName: 'Gemini 4 Argon',
    family: 'gemini',
    modelKeys: ['Gemini 4 Argon'],
    buckets: [{ id: 'weekly', displayName: 'Weekly limit', remainingFraction: .005 }]
  }]));
  const quotaButton = f.shadow.getElementById('quota-trigger');
  assert.equal(f.shadow.getElementById('quota-weekly').attrs['data-state'], 'empty');
  assert.equal(f.shadow.getElementById('quota-value').textContent, '0');
  assert.match(quotaButton.attrs['aria-label'], /0%/);
  assert.equal(f.shadow.getElementById('quota-weekly-fill').attrs['stroke-dashoffset'], '100');
  assert.match(allText(f.shadow.getElementById('quota-body')), /0% 剩余/);
  f.win.__easyagContext.dispose();
});

test('model usage refreshes every minute and after sending a message', () => {
  const f = fixture({ quota: true }); f.install();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].type, 'quota-metrics');
  f.receiveQuota(quotaResult([]));

  f.advance(60000); f.tick();
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent.at(-1).forceQuota, true);

  f.doc.events.keydown({ key: 'Enter', shiftKey: false, isComposing: false, target: f.editor });
  f.tick();
  f.win.__easyagContext.receive(f.sent[1].requestId, quotaResult([]));
  f.advance(1500); f.tick();
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent.at(-1).forceQuota, true);
  f.win.__easyagContext.dispose();
});
