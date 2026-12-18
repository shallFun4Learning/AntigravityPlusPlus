// Local composer geometry checks adapted from Antigrative Dashboard (MIT).
// Copyright (c) 2026 AG Pulse contributors. See THIRD-PARTY-NOTICES.md.
function installContextWidget(win, doc, options, report, readConversationId, binding) {
  if ((options.context || options.quota) && binding && win.__easyagContext?.binding === binding) {
    win.__easyagContext.configure(options);
    return;
  }
  win.__easyagContext?.dispose();
  if (!options.context && !options.quota) return;
  const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let node, shadow, button, card, quotaButton, quotaCard, composer;
  let route = null, sequence = 0, disposed = false;
  let observer, resizeObserver, frame, sendTimer;
  const contextFeed = { enabled: options.context, pending: null, data: null, lastFetch: 0, queued: false };
  const quotaFeed = { enabled: options.quota, pending: null, data: null, lastFetch: 0, queued: false };
  const REFRESH_INTERVAL_MS = 60000;
  const now = () => typeof win.__easyagNow === 'function' ? win.__easyagNow() : Date.now();
  const conversationId = () => {
    if (readConversationId) return readConversationId(win, doc);
    const id = win.location.pathname.match(/\/c\/([^/]+)/)?.[1];
    return id && GUID.test(id) ? id.toLowerCase() : null;
  };
  const visible = element => element?.isConnected && !element.closest('[hidden],[inert]')
    && element.getClientRects().length && win.getComputedStyle(element).visibility !== 'hidden';
  // Side Question renders a second full composer, but /c/<id> still names the
  // main conversation. Never pair its editor or model selector with that route.
  const sideComposer = '[data-side-panel-composer],[data-testid="side-question-tab-content"],'
    + '[data-testid="side-question-tab-composer"],[data-testid="side-question-panel"],[data-testid="subagent-tab-composer"]';
  const inSideComposer = element => Boolean(element?.closest?.(sideComposer));
  const mainControl = element => !inSideComposer(element) && visible(element);
  function safeLayout(pair) {
    const style = win.getComputedStyle(pair.row), branchStyle = win.getComputedStyle(pair.branch);
    if (!['flex', 'inline-flex'].includes(style.display) || style.flexDirection !== 'row'
      || ['absolute', 'fixed'].includes(style.position) || ['absolute', 'fixed'].includes(branchStyle.position)
      || pair.row.closest('header,[role="banner"]')) return false;
    const r = pair.row.getBoundingClientRect(), e = pair.editor.getBoundingClientRect(), p = pair.row.parentElement.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && e.width > 0 && e.height > 0
      && Math.max(0, r.top - e.bottom, e.top - r.bottom) <= 48
      && Math.min(r.bottom, e.bottom) - Math.max(r.top, e.top) <= 2
      && Math.min(r.right, e.right) > Math.max(r.left, e.left) && p.height <= e.height + r.height + 96;
  }
  function findComposer() {
    const editors = [...doc.querySelectorAll('[contenteditable="true"][role="textbox"],[contenteditable="true"][role="combobox"]')].filter(mainControl);
    const pairs = [];
    for (const anchor of doc.querySelectorAll('[data-testid="model-selector-trigger"]')) {
      if (!mainControl(anchor)) continue;
      const view = anchor.closest('[data-testid="conversation-view"]');
      for (const editor of editors) {
        if (editor.closest('[data-testid="conversation-view"]') !== view) continue;
        let row = anchor.parentElement, distance = 0;
        while (row?.parentElement && !row.parentElement.contains(editor) && row.parentElement !== doc.body) { row = row.parentElement; distance++; }
        if (!row || row.contains(editor) || !row.parentElement?.contains(editor) || [doc.body, doc.documentElement].includes(row.parentElement)) continue;
        let branch = anchor;
        while (branch.parentElement !== row) branch = branch.parentElement;
        const pair = { row, branch, editor, anchor, distance, view };
        if (safeLayout(pair)) pairs.push(pair);
      }
    }
    // Prefer the host's conversation view. Within it, preserve the ambiguity
    // guard rather than choosing by DOM order, focus or pane width.
    const primary = pairs.filter(pair => pair.view);
    const candidates = primary.length ? primary : pairs;
    candidates.sort((a, b) => a.distance - b.distance);
    return candidates.length && (candidates.length === 1 || candidates[0].distance < candidates[1].distance) ? candidates[0] : null;
  }
  function hideCard(target, trigger) {
    if (!target) return;
    if (target.hasAttribute('popover') && target.matches(':popover-open')) target.hidePopover();
    target.hidden = true;
    trigger?.setAttribute('aria-expanded', 'false');
  }
  function hideCards() {
    hideCard(card, button);
    hideCard(quotaCard, quotaButton);
  }
  function positionCard(target, trigger) {
    if (!target || target.hidden || !trigger || !node?.isConnected) return;
    const split = node.closest('[data-testid="aux-pane-split"]');
    const pane = split && Array.from(split.children).find(child => child.contains(node));
    const bounds = pane?.getBoundingClientRect();
    const left = Math.max(0, bounds?.left ?? 0) + 8;
    const right = Math.min(win.innerWidth, bounds?.right ?? win.innerWidth) - 8;
    const top = Math.max(0, bounds?.top ?? 0) + 8;
    const bottom = Math.min(win.innerHeight, bounds?.bottom ?? win.innerHeight) - 8;
    const r = trigger.getBoundingClientRect(), width = Math.max(0, Math.min(304, right - left));
    target.style.width = width + 'px';
    target.style.maxHeight = Math.max(0, bottom - top) + 'px';
    target.style.left = Math.max(left, Math.min(r.left, right - width)) + 'px';
    const height = target.getBoundingClientRect().height;
    target.style.top = Math.max(top, Math.min(r.top - height - 8, bottom - height)) + 'px';
  }
  function showCard() {
    if (!node?.isConnected || node.hidden) return;
    hideCards();
    card.hidden = false;
    if (card.hasAttribute('popover') && !card.matches(':popover-open')) card.showPopover();
    button.setAttribute('aria-expanded', 'true');
    positionCard(card, button);
    if (!contextFeed.pending && now() - contextFeed.lastFetch >= 1200) {
      contextFeed.queued = true;
      refresh();
    }
  }
  function showQuotaCard() {
    if (!node?.isConnected || node.hidden) return;
    hideCards();
    quotaCard.hidden = false;
    if (quotaCard.hasAttribute('popover') && !quotaCard.matches(':popover-open')) quotaCard.showPopover();
    quotaButton.setAttribute('aria-expanded', 'true');
    positionCard(quotaCard, quotaButton);
  }
  const compact = value => value >= 1000 ? (value / 1000).toFixed(1).replace(/\.0$/, '') + 'K' : String(value);
  const make = (tag, attrs, ...children) => {
    const element = ['svg', 'circle', 'text', 'path', 'g'].includes(tag)
      ? doc.createElementNS('http://www.w3.org/2000/svg', tag) : doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
    for (const child of children) {
      if (child !== null && child !== undefined) {
        element.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child);
      }
    }
    return element;
  };
  const clampFraction = value => typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(1, value)) : null;
  const quotaPercentage = value => {
    const fraction = clampFraction(value);
    if (fraction === null) return null;
    return fraction < 0.01 ? 0 : Math.round(fraction * 100);
  };
  const normalizeModel = value => String(value || '')
    .replace(/\b(?:high|medium|low|new|notice)\b/gi, '')
    .replace(/[高低中]/g, '')
    .replace(/[^a-z0-9]+/gi, '')
    .toLowerCase();
  const modelFamily = value => {
    const model = normalizeModel(value);
    if (model.includes('gemini')) return 'gemini';
    if (model.includes('claude') || model.includes('gpt')) return 'claude-gpt';
    return null;
  };
  const isAggregateGroup = group => {
    const name = normalizeModel(group?.displayName);
    return ['gemini', 'geminimodels', 'claudegpt', 'claudegptmodels', 'claudeandgpt', 'claudeandgptmodels',
      'thirdparty', 'thirdpartymodels', '3p'].includes(name);
  };
  function quotaSelection() {
    const groups = quotaFeed.data?.quota?.groups || [];
    const domModel = typeof composer?.anchor?.textContent === 'string'
      ? composer.anchor.textContent.replace(/\s+/g, ' ').trim().slice(0, 100) : '';
    const model = domModel || contextFeed.data?.context?.model || contextFeed.data?.speed?.model || '';
    const key = normalizeModel(model);
    const exact = key ? groups.filter(group => [group.displayName, ...(group.modelKeys || [])].some(value => {
      const candidate = normalizeModel(value);
      return candidate && (candidate === key || candidate.includes(key) || key.includes(candidate) && candidate.length >= 6);
    })) : [];
    const family = modelFamily(model);
    const aggregate = family ? groups.filter(group => group.family === family && isAggregateGroup(group)) : [];
    const specificExact = exact.filter(group => !isAggregateGroup(group));
    const selected = specificExact.length ? specificExact : exact.length ? exact : aggregate;
    const buckets = selected.flatMap(group => group.buckets || []);
    function reading(kind) {
      const matching = buckets.filter(bucket => bucket.window === kind);
      const usable = matching.filter(bucket => !bucket.disabled && clampFraction(bucket.remainingFraction) !== null);
      if (!usable.length) {
        return { state: matching.length && matching.every(bucket => bucket.disabled) ? 'disabled' : 'unknown' };
      }
      const fraction = Math.min(...usable.map(bucket => clampFraction(bucket.remainingFraction)));
      const percent = quotaPercentage(fraction);
      return { state: percent === 0 ? 'empty' : 'live', percent, fraction: percent === 0 ? 0 : fraction };
    }
    const legacy = quotaFeed.data?.quota?.source === 'legacy-status' ? reading(null) : null;
    return { groups, selected, short: reading('5h'), weekly: reading('weekly'), legacy };
  }
  function resetText(bucket) {
    if (bucket?.resetDescription) return bucket.resetDescription;
    if (!bucket?.resetAt) return '';
    const remaining = new Date(bucket.resetAt).getTime() - now();
    if (!Number.isFinite(remaining) || remaining <= 0) return '即将重置';
    const minutes = Math.ceil(remaining / 60000);
    if (minutes < 60) return `将在 ${minutes} 分钟后重置`;
    const hours = Math.floor(minutes / 60), restMinutes = minutes % 60;
    if (hours < 24) return `将在 ${hours} 小时${restMinutes ? ` ${restMinutes} 分钟` : ''}后重置`;
    const days = Math.floor(hours / 24), restHours = hours % 24;
    return `将在 ${days} 天${restHours ? ` ${restHours} 小时` : ''}后重置`;
  }
  function quotaRing(value, size = 20) {
    const fraction = clampFraction(value);
    const svg = make('svg', { viewBox: '0 0 24 24', width: String(size), height: String(size), 'aria-hidden': 'true' });
    svg.appendChild(make('circle', { class: 'quota-track', cx: '12', cy: '12', r: '9', fill: 'none', stroke: 'currentColor', 'stroke-width': '2' }));
    const fill = make('circle', {
      class: 'quota-fill', cx: '12', cy: '12', r: '9', fill: 'none', stroke: 'currentColor',
      'stroke-width': '2', 'stroke-dasharray': '56.549', 'stroke-dashoffset': String(56.549 * (1 - (fraction ?? 0)))
    });
    svg.appendChild(fill);
    return svg;
  }
  function renderQuotaDetails(selection) {
    const body = shadow?.getElementById('quota-body');
    if (!body) return;
    if (typeof body.replaceChildren === 'function') body.replaceChildren();
    else {
      body.textContent = '';
      if (Array.isArray(body.children)) body.children.length = 0;
    }
    if (!selection.groups.length) {
      body.appendChild(make('p', { class: 'quota-empty' }, quotaFeed.data?.quota?.state === 'live' ? '当前模型暂无可用额度窗口。' : '当前用量不可用，将自动重试。'));
      return;
    }
    const selectedIds = new Set(selection.selected.map(group => group.id));
    for (const group of selection.groups) {
      const heading = make('h4', { class: selectedIds.has(group.id) ? 'quota-group selected' : 'quota-group' }, group.displayName);
      body.appendChild(heading);
      for (const bucket of group.buckets || []) {
        const fraction = bucket.disabled ? null : clampFraction(bucket.remainingFraction);
        const percentValue = quotaPercentage(fraction);
        const percent = bucket.disabled ? '已停用' : percentValue === null ? '—' : `${percentValue}% 剩余`;
        const reset = resetText(bucket);
        const left = make('div', { class: 'quota-window-left' },
          make('div', { class: 'quota-window-name' }, bucket.displayName),
          ...(reset ? [make('div', { class: 'quota-reset' }, reset)] : []));
        const right = make('div', { class: 'quota-window-value' }, make('span', {}, percent),
          quotaRing(percentValue === 0 ? 0 : fraction));
        body.appendChild(make('div', { class: 'quota-window' }, left, right));
      }
    }
  }
  function renderContext() {
    if (!button) return;
    const data = contextFeed.data;
    const context = data?.context, speed = data?.speed;
    const fromTranscript = data?.source === 'transcript';
    const fromConversationDb = data?.source === 'conversation-db';
    const estimate = context?.postCompactionEstimated ? '压缩后估算' : context?.maxTokensEstimated ? '参考' : '估算';
    const percentage = typeof context?.usedFraction === 'number' ? Math.round(context.usedFraction * 100) : null;
    const hasLocalTokens = percentage === null && fromTranscript && typeof context?.usedTokens === 'number';
    const contextValue = hasLocalTokens ? compact(context.usedTokens) : '—';
    shadow.getElementById('context-value').textContent = percentage !== null
      ? String(Math.min(999, percentage)) + (percentage > 999 ? '+' : '')
      : contextValue;
    shadow.getElementById('context-fill').style.strokeDashoffset = percentage !== null
      ? String(62.832 * (1 - Math.max(0, Math.min(1, context.usedFraction))))
      : '62.832';
    const resolvedEndpoint = context?.endpointModel
      || ((!context?.model || !speed?.model || context.model === speed.model) ? speed?.endpointModel : '')
      || '';
    const cacheSuffix = fromTranscript && typeof context?.cacheReadTokens === 'number' && context.cacheReadTokens > 0
      ? ` · 缓存 ${compact(context.cacheReadTokens)}` : '';
    button.setAttribute('aria-label', percentage !== null
      ? `上下文${estimate} ${percentage}%${resolvedEndpoint ? '，底层模型 ' + resolvedEndpoint : ''}，点击查看详情`
      : hasLocalTokens
        ? `上下文已用 ${compact(context.usedTokens)} tokens${resolvedEndpoint ? '，底层模型 ' + resolvedEndpoint : ''}，点击查看详情`
        : '上下文估算暂不可用，点击查看详情');
    button.dataset.tone = percentage >= 90 ? 'high' : percentage >= 75 ? 'medium' : 'normal';
    button.title = percentage !== null
      ? `Antigravity++ 上下文${estimate} ${percentage}%${resolvedEndpoint ? ' · ' + resolvedEndpoint : ''} · 点击查看详情`
      : hasLocalTokens
        ? `Antigravity++ 上下文已用 ${compact(context.usedTokens)} tokens${resolvedEndpoint ? ' · ' + resolvedEndpoint : ''} · 点击查看详情`
        : 'Antigravity++ 上下文估算暂不可用 · 点击查看详情';
    shadow.getElementById('usage').textContent = context
      ? context.maxTokens === null
        ? `${compact(context.usedTokens)} / 容量未知 tokens${cacheSuffix}`
        : `${compact(context.usedTokens)} / ${context.maxTokensEstimated ? '~' : ''}${compact(context.maxTokens)} tokens${context.maxTokensEstimated ? '（参考）' : ''}${cacheSuffix}`
      : '暂不可用';
    const domModel = typeof composer?.anchor?.textContent === 'string' ? composer.anchor.textContent.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    const resolvedModel = context?.model || speed?.model || domModel || resolvedEndpoint || '—';
    shadow.getElementById('model').textContent = resolvedModel;
    const endpointNode = shadow.getElementById('endpoint');
    if (endpointNode) endpointNode.textContent = resolvedEndpoint || '—';
    shadow.getElementById('speed').textContent = speed ? `${speed.tokensPerSecond.toFixed(1)} tok/s`
      : fromTranscript ? '暂不支持' : '等待有效请求';
    shadow.getElementById('ttft').textContent = speed?.ttftSeconds !== null && speed?.ttftSeconds !== undefined ? `${speed.ttftSeconds.toFixed(2)} 秒` : '—';
    const noteModel = speed?.model || context?.model || domModel || resolvedEndpoint;
    shadow.getElementById('speedNote').textContent = !speed
      ? (fromTranscript
        ? `已从本地只读对话记录恢复 token 统计${context?.maxTokensEstimated ? '；容量为参考上限估算' : '；当前模型容量未知'}。`
        : '速度来自请求完成后的元数据，不是瞬时速度。')
      : `${speed.basis === 'response' ? '按可见输出计算' : '输出字段不全，按总输出计算'}${speed.shortSample ? '；短样本波动较大' : ''}。${noteModel ? '采样模型：' + noteModel : ''}`;
    const liveNote = fromConversationDb
      ? '数据来自本地只读对话数据库。'
      : fromTranscript
        ? '数据来自本地只读 transcript.jsonl（最近已生成步骤）。'
        : context?.postCompactionEstimated
          ? '上下文为压缩后估算，下一次请求会更新用量。'
          : '上下文为最近请求开始时的宿主估算。';
    shadow.getElementById('updated').textContent = data?.state === 'live'
      ? `采集于 ${new Date(data.sampledAt).toLocaleTimeString()}；${liveNote}`
      : contextFeed.pending ? '正在读取本地统计…'
        : !route ? '打开对话并发送消息后，可查看上下文统计。'
          : '当前统计不可用，将自动重试；不影响其他增强功能。';
    positionCard(card, button);
  }
  function renderArc(kind, label, reading) {
    const arc = shadow.getElementById('quota-' + kind);
    arc.setAttribute('data-state', reading.state);
    const fill = shadow.getElementById('quota-' + kind + '-fill');
    fill.setAttribute('stroke-dashoffset', String(100 - (reading.fraction ?? 0) * 100));
    if (reading.state === 'disabled') return label + '已停用';
    if (reading.state === 'unknown') return label + '暂不可用';
    return `${label}剩余 ${reading.percent}%`;
  }
  function renderQuota() {
    if (!quotaButton) return;
    const quota = quotaSelection();
    quotaButton.dataset.mode = quota.legacy ? 'legacy' : 'split';
    const readings = quota.legacy ? [quota.legacy] : [quota.short, quota.weekly];
    const percentages = readings.map(reading => reading.percent).filter(Number.isFinite);
    quotaButton.dataset.state = percentages.length ? 'live' : 'unknown';
    shadow.getElementById('quota-value').textContent = percentages.length ? String(Math.min(...percentages)) : '—';
    const label = quota.legacy
      ? renderArc('legacy', '模型总额度', quota.legacy)
      : [renderArc('5h', '5 小时额度', quota.short), renderArc('weekly', '周额度', quota.weekly)].join('，');
    quotaButton.setAttribute('aria-label', label + '，点击查看详情');
    quotaButton.title = label + ' · 点击查看详情';
    renderQuotaDetails(quota);
    positionCard(quotaCard, quotaButton);
  }
  function createNode() {
    node = doc.createElement('span');
    node.id = 'easyag-context-monitor';
    node.style.cssText = 'display:flex;flex:0 1 auto;min-width:0;max-width:130px;margin:0 4px;position:relative;overflow:visible;';
    shadow = node.attachShadow({ mode: 'open' });
    shadow.appendChild(make("style", {}, `
      :host{font:11px system-ui,sans-serif;color:inherit}.strip{display:flex;align-items:center;gap:3px;min-width:0}button{font:inherit;color:inherit;cursor:pointer;border:0;border-radius:5px;background:transparent;padding:3px;white-space:nowrap}
      .indicator{display:flex;align-items:center;justify-content:center;gap:3px;height:28px;box-sizing:border-box;min-width:28px;font-variant-numeric:tabular-nums}.indicator svg{width:24px;height:24px;flex:none}.ring-track{opacity:.17}.ring-fill{transform:rotate(-90deg);transform-origin:12px 12px}.ring-number{font:700 7px system-ui,sans-serif;fill:currentColor}.indicator[data-tone=normal]{color:inherit}.indicator[data-tone=low]{color:#6faec7}
      .quota-indicator{color:#16a34a}.quota-indicator[data-state=unknown]{opacity:.55}
      .quota-indicator[data-mode=legacy] .split-arc,.quota-indicator[data-mode=split] .legacy-arc{display:none}
      .arc-track,.quota-track{opacity:.18}
      .quota-indicator g:not([data-state=live]) .arc-fill{display:none}
      .quota-indicator g:is([data-state=unknown],[data-state=disabled]) .arc-track{stroke-dasharray:.01 3.2;opacity:.3}
      .quota-track,.quota-fill{transform:rotate(-90deg);transform-origin:12px 12px}
      button:hover,button:focus-visible{background:color-mix(in srgb,currentColor 10%,transparent)}button:focus-visible{outline:1px solid currentColor}button[data-tone=medium]{color:#c69026}button[data-tone=high]{color:#e16e65}
      .card{box-sizing:border-box;position:fixed;inset:auto;margin:0;z-index:2147483000;max-height:calc(100vh - 16px);overflow:auto;padding:14px;border-radius:10px;border:1px solid var(--vscode-widget-border,#7776);background:var(--vscode-editorWidget-background,Canvas);color:var(--vscode-editor-foreground,CanvasText);box-shadow:0 8px 24px #0003;font:12px system-ui,sans-serif}
      [hidden]{display:none!important}.head{display:flex;justify-content:space-between;align-items:center}.head button{font-size:16px}dl{margin:10px 0}dl div{display:flex;gap:12px;justify-content:space-between;margin:8px 0}dt{opacity:.7}dd{margin:0;max-width:65%;text-align:right;overflow-wrap:anywhere}.note{font-size:11px;line-height:1.6;opacity:.7;margin:8px 0 0}
      .quota-group{font-size:13px;margin:12px 0 6px}.quota-group.selected{color:#16a34a}.quota-window{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:9px 0}.quota-window-left{min-width:0}.quota-window-name{font-size:12px}.quota-reset{font-size:11px;line-height:1.45;opacity:.68}.quota-window-value{display:flex;align-items:center;gap:7px;white-space:nowrap;font-variant-numeric:tabular-nums;color:#16a34a}.quota-window-value svg{flex:none}.quota-empty{opacity:.7;line-height:1.5}
    `));
    shadow.appendChild(make('div', { id: 'strip', class: 'strip' }));
    // Keep host focus handlers from swallowing clicks without cancelling keyboard defaults.
    for (const type of ['pointerdown', 'mousedown', 'click']) node.addEventListener(type, event => event.stopPropagation());
    syncControls();
  }
  function makeIndicator(id, className, details, label, icon) {
    return make('button', { id, class: className, type: 'button', 'aria-expanded': 'false', 'aria-controls': details, 'aria-label': label },
      icon);
  }
  function contextIcon() {
    return make('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' },
        make('circle', { class: 'ring-track', cx: '12', cy: '12', r: '10', fill: 'none', stroke: 'currentColor', 'stroke-width': '2' }),
        make('circle', { id: 'context-fill', class: 'ring-fill', cx: '12', cy: '12', r: '10', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-dasharray': '62.832', 'stroke-dashoffset': '62.832' }),
        make('text', { id: 'context-value', class: 'ring-number', x: '12', y: '12', 'text-anchor': 'middle', 'dominant-baseline': 'central' }, '—'));
  }
  function quotaIcon() {
    function arc(kind, shape) {
      return make('g', { id: 'quota-' + kind, class: kind === 'legacy' ? 'legacy-arc' : 'split-arc' },
        make('path', { class: 'arc-track', d: shape }),
        make('path', { id: 'quota-' + kind + '-fill', class: 'arc-fill', d: shape,
          pathLength: '100', 'stroke-dasharray': '100', 'stroke-dashoffset': '100' }));
    }
    return make('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor',
      'stroke-width': '2', 'stroke-linecap': 'round' },
      arc('5h', 'M4.34 5.57 A10 10 0 0 1 19.66 5.57'),
      arc('weekly', 'M21.85 10.26 A10 10 0 1 1 2.15 10.26'),
      arc('legacy', 'M12 2 A10 10 0 1 1 12 22 A10 10 0 1 1 12 2'),
      make('text', { id: 'quota-value', class: 'ring-number', x: '12', y: '12', 'text-anchor': 'middle',
        'dominant-baseline': 'central', stroke: 'none' }, '—'));
  }
  function createContextControls(strip) {
    button = makeIndicator('trigger', 'indicator', 'details', '上下文估算', contextIcon());
    strip.insertBefore(button, strip.firstChild);
    card = shadow.appendChild(make("section", {"id": "details", "class": "card", "role": "region", "aria-label": "Antigravity++ 上下文详情", "hidden": ""},
      make("div", {"class": "head"},
        make("strong", {}, "上下文估算"),
        make("button", {"id": "close", "type": "button", "aria-label": "关闭详情"}, "×")
      ),
      make("dl", {},
        make("div", {},
          make("dt", {}, "占用 / 容量"),
          make("dd", {"id": "usage"})
        ),
        make("div", {},
          make("dt", {}, "采样模型"),
          make("dd", {"id": "model"})
        ),
        make("div", {"id": "endpoint-row"},
          make("dt", {}, "底层端点模型"),
          make("dd", {"id": "endpoint"})
        ),
        make("div", {},
          make("dt", {}, "最近有效请求速度"),
          make("dd", {"id": "speed"})
        ),
        make("div", {},
          make("dt", {}, "该请求首 token 等待"),
          make("dd", {"id": "ttft"})
        )
      ),
      make("p", {"class": "note", "id": "speedNote"}),
      make("p", {"class": "note", "id": "updated"}),
      make("p", {"class": "note"}, "占用可能在压缩后下降；百分比不代表模型能记住多少内容。")
    ));
    bindCard(button, card, 'close', showCard);
    renderContext();
  }
  function createQuotaControls(strip) {
    quotaButton = makeIndicator('quota-trigger', 'indicator quota-indicator', 'quota-details', '模型用量', quotaIcon());
    strip.appendChild(quotaButton);
    quotaCard = shadow.appendChild(make("section", {"id": "quota-details", "class": "card", "role": "region", "aria-label": "Antigravity++ 模型用量", "hidden": ""},
      make("div", {"class": "head"},
        make("strong", {}, "用量"),
        make("button", {"id": "quota-close", "type": "button", "aria-label": "关闭用量详情"}, "×")
      ),
      make("div", {"id": "quota-body"})
    ));
    bindCard(quotaButton, quotaCard, 'quota-close', showQuotaCard);
    renderQuota();
  }
  function bindCard(trigger, details, closeId, show) {
    if (typeof details.showPopover === 'function') details.setAttribute('popover', 'manual');
    trigger.addEventListener('click', () => { if (details.hidden) show(); else hideCard(details, trigger); });
    shadow.getElementById(closeId).addEventListener('click', () => { hideCard(details, trigger); trigger.focus({ preventScroll: true }); });
  }
  function syncControls() {
    if (!shadow) return;
    const strip = shadow.getElementById('strip');
    if (contextFeed.enabled && !button) createContextControls(strip);
    if (!contextFeed.enabled && button) {
      hideCard(card, button); card.remove(); button.remove(); card = button = null;
    }
    if (quotaFeed.enabled && !quotaButton) createQuotaControls(strip);
    if (!quotaFeed.enabled && quotaButton) {
      hideCard(quotaCard, quotaButton); quotaCard.remove(); quotaButton.remove(); quotaCard = quotaButton = null;
    }
  }
  function fit() {
    if (!node?.isConnected || !composer) return;
    if (node.hidden) {
      node.hidden = false;
      node.style.display = 'flex';
    }
    const r = node.getBoundingClientRect(), row = composer.row.getBoundingClientRect();
    let blocked = r.width + 1 < shadow.getElementById('strip').scrollWidth || r.right > row.right + 1 || r.left < row.left - 1 || !safeLayout(composer);
    const controlSelector = 'button,input,[role="button"],[role="combobox"]';
    if (!blocked) for (const control of composer.row.parentElement.querySelectorAll(controlSelector)) {
      if (!mainControl(control)) continue;
      const c = control.getBoundingClientRect();
      const overlap = Math.min(r.right, c.right) - Math.max(r.left, c.left) > 1
        && Math.min(r.bottom, c.bottom) - Math.max(r.top, c.top) > 1;
      if ((control.clientWidth > 0 && control.scrollWidth > control.clientWidth + 1) || overlap) {
        blocked = true;
        break;
      }
    }
    if (!blocked && r.width > 4 && typeof doc.elementFromPoint === 'function') {
      const middleY = (r.top + r.bottom) / 2;
      for (const point of [r.left + 2, (r.left + r.right) / 2, r.right - 2]) {
        const hit = doc.elementFromPoint(point, middleY);
        if (!hit || hit === node || node.contains(hit)) continue;
        if (hit.closest?.(controlSelector)) { blocked = true; break; }
      }
    }
    if (node.hidden !== blocked) {
      node.hidden = blocked;
      node.style.display = blocked ? 'none' : 'flex';
    }
    if (blocked) hideCards();
  }
  function syncTheme() {
    if (!node || !composer) return;
    node.style.color = win.getComputedStyle(composer.row).color;
    let background;
    for (let element = composer.editor; element && element !== doc.documentElement; element = element.parentElement) {
      const value = win.getComputedStyle(element).backgroundColor;
      if (value && value !== 'transparent' && value !== 'rgba(0, 0, 0, 0)') { background = value; break; }
    }
    for (const target of [card, quotaCard]) {
      if (!target) continue;
      if (background) target.style.background = background;
      if (node.style.color) target.style.color = node.style.color;
    }
  }
  function syncRoute() {
    const next = contextFeed.enabled ? conversationId() : null;
    if (next === route) return;
    route = next;
    resetFeed(contextFeed);
    hideCard(card, button); renderContext();
  }
  function mount() {
    syncRoute();
    // The model selector and quota indicator are useful on the new-conversation
    // page too. Quota statistics do not require a conversation ID.
    const found = findComposer();
    if (!found) { hideCards(); node?.remove(); composer = null; resizeObserver?.disconnect(); return; }
    const changed = composer?.row !== found.row || composer?.branch !== found.branch || composer?.editor !== found.editor;
    composer = found;
    if (!node) createNode();
    if (node.parentElement !== found.row || !node.isConnected || changed) {
      hideCards(); found.row.insertBefore(node, found.branch.nextSibling);
      resizeObserver?.disconnect();
      if (typeof win.ResizeObserver === 'function') {
        resizeObserver ||= new win.ResizeObserver(schedule);
        for (const target of [found.row, found.editor, found.branch]) resizeObserver.observe(target);
      }
    }
    syncTheme(); fit(); positionCard(card, button); positionCard(quotaCard, quotaButton);
  }
  const attribute = (element, name) => {
    if (!element) return '';
    if (typeof element.getAttribute === 'function') return element.getAttribute(name) || '';
    return element.attrs?.[name] || '';
  };
  const isButton = element => element?.tagName === 'BUTTON' || attribute(element, 'role') === 'button';
  const isSendControl = element => {
    if (!isButton(element)) return false;
    const description = [
      attribute(element, 'aria-label'),
      attribute(element, 'data-testid'),
      attribute(element, 'title'),
      attribute(element, 'name'),
      element.textContent
    ].filter(Boolean).join(' ');
    return /send|submit|发送|提交/i.test(description);
  };
  const controlFromEvent = event => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    return path.find(isButton);
  };
  const belongsToComposer = control => Boolean(control && composer && !inSideComposer(control)
    && (composer.row?.contains?.(control) || composer.row?.parentElement?.contains?.(control)));
  function scheduleSendRefresh() {
    if (disposed || typeof win.setTimeout !== 'function') return;
    if (sendTimer !== undefined) win.clearTimeout(sendTimer);
    sendTimer = win.setTimeout(() => {
      sendTimer = undefined;
      refresh(true);
    }, 800);
  }
  function resetFeed(feed) {
    feed.pending = null; feed.data = null; feed.lastFetch = 0; feed.queued = false;
  }
  function refresh(force = false) {
    if (disposed || doc.hidden || !node?.isConnected || node.hidden) return;
    const timestamp = now();
    for (const feed of [contextFeed, quotaFeed]) {
      const isContext = feed === contextFeed;
      if (!feed.enabled || (isContext && !route)) continue;
      if (force) feed.queued = true;
      if (feed.pending && timestamp - feed.pending.at < 25000) continue;
      if (feed.pending) { feed.pending = null; feed.lastFetch = 0; }
      const interval = isContext && feed.data?.retryAfterMs ? feed.data.retryAfterMs : REFRESH_INTERVAL_MS;
      if (feed.lastFetch && timestamp - feed.lastFetch < (feed.queued ? 1200 : interval)) continue;
      const forceQuota = feed.queued || feed.lastFetch > 0;
      if (feed.data?.sampledAt && timestamp - feed.data.sampledAt > REFRESH_INTERVAL_MS) feed.data = null;
      const requestId = String(++sequence);
      feed.pending = { requestId, at: timestamp };
      feed.lastFetch = timestamp;
      const event = isContext ? { type: 'context-metrics', conversationId: route, requestId }
        : { type: 'quota-metrics', forceQuota, requestId };
      feed.queued = false;
      try { report(event); } catch { feed.pending = null; feed.data = null; }
    }
    renderContext(); renderQuota();
  }
  function receive(requestId, result) {
    if (disposed) return;
    const feed = [contextFeed, quotaFeed].find(item => item.pending?.requestId === requestId);
    if (!feed) return;
    if (feed === contextFeed && (route !== conversationId() || result?.conversationId !== route)) return;
    feed.pending = null;
    feed.data = result;
    if (feed === contextFeed) renderContext(); else renderQuota();
    fit();
    if (feed.queued) refresh();
  }
  function configure(next) {
    for (const [feed, enabled] of [[contextFeed, next.context], [quotaFeed, next.quota]]) {
      if (feed.enabled !== enabled) resetFeed(feed);
      // The bridge drops responses from the previous injection generation.
      else if (feed.pending) { feed.pending = null; feed.lastFetch = 0; }
      feed.enabled = enabled;
    }
    syncControls(); mount(); refresh();
  }
  function schedule() {
    if (disposed || frame !== undefined) return;
    frame = win.requestAnimationFrame(() => { frame = undefined; if (!disposed) { mount(); refresh(); } });
  }
  const onPointer = event => { if (!event.composedPath().includes(node)) hideCards(); };
  const onSendClick = event => {
    if (event.composedPath?.().includes(node)) return;
    const control = controlFromEvent(event);
    if (belongsToComposer(control) && isSendControl(control)) scheduleSendRefresh();
  };
  const onSubmit = event => {
    if (belongsToComposer(event.target)) scheduleSendRefresh();
  };
  const onKey = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing
      && composer?.editor && !inSideComposer(event.target) && (event.target === composer.editor || composer.editor.contains?.(event.target))) {
      scheduleSendRefresh();
      return;
    }
    if (event.key === 'Escape') {
      const focused = shadow?.activeElement;
      hideCards();
      if (focused) (quotaButton && (focused === quotaButton || quotaCard?.contains(focused)) ? quotaButton : button)?.focus({ preventScroll: true });
    }
  };
  doc.addEventListener('pointerdown', onPointer);
  doc.addEventListener('click', onSendClick, true);
  doc.addEventListener('submit', onSubmit, true);
  doc.addEventListener('keydown', onKey);
  doc.addEventListener('scroll', schedule, true);
  win.addEventListener('resize', schedule);
  observer = new win.MutationObserver(records => {
    const stableComposer = node?.isConnected && composer?.row.isConnected && composer?.editor.isConnected;
    if (records.some(({ target }) => {
      if (target === node || node?.contains(target)) return false;
      const element = target.nodeType === 1 ? target : target.parentElement;
      return !stableComposer || composer.row.parentElement.contains(element)
        || !element?.closest?.('[data-testid*="message-content"],pre,code');
    })) schedule();
  });
  observer.observe(doc.documentElement, { childList: true, subtree: true });
  const timer = win.setInterval(() => { mount(); refresh(); }, 1000);
  win.__easyagContext = { binding, configure, receive, dispose() {
    disposed = true; resetFeed(contextFeed); resetFeed(quotaFeed); hideCards(); node?.remove();
    if (sendTimer !== undefined) win.clearTimeout(sendTimer);
    win.clearInterval(timer); if (frame !== undefined) win.cancelAnimationFrame(frame);
    observer.disconnect(); resizeObserver?.disconnect();
    doc.removeEventListener('pointerdown', onPointer); doc.removeEventListener('click', onSendClick, true);
    doc.removeEventListener('submit', onSubmit, true); doc.removeEventListener('keydown', onKey);
    doc.removeEventListener('scroll', schedule, true); win.removeEventListener('resize', schedule);
    delete win.__easyagContext;
  } };
  mount(); refresh();
}

module.exports = { installContextWidget };
