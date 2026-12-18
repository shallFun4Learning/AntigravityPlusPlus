// Optional real Chromium layout check. Uses a synthetic host, never a logged-in AG.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { CdpConnection } = require('../adapters/desktop/cdp');
const { waitForBrowserPage } = require('./browser-ready.cjs');
const { installContextWidget } = require('../features/context-widget');
const { currentConversationId } = require('../features/conversation-context');
const { installI18n, loadDictionary } = require('../features/i18n');
const id = '11111111-1111-1111-1111-111111111111';
const otherId = '22222222-2222-2222-2222-222222222222';
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function checkSideQuestion(evaluate) {
  // The desktop client renders another full agent input in the same document.
  // Keep the sidebar first in DOM order to catch accidental first-match fixes.
  const layout = () => evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
  const snapshot = () => evaluate(`(() => {
    const ring = document.getElementById('easyag-context-monitor');
    return {
      count: document.querySelectorAll('#easyag-context-monitor').length,
      main: !!ring?.closest('[data-testid="conversation-view"]'),
      visible: !!ring?.getClientRects().length && !ring.hidden,
      context: ring?.shadowRoot.getElementById('context-value')?.textContent,
      quota: ring?.shadowRoot.getElementById('quota-value')?.textContent
    };
  })()`);
  const expected = { count: 1, main: true, visible: true, context: '43', quota: '67' };
  await evaluate(`(() => {
    const main = document.querySelector('.antigravity-agent-side-panel');
    main.dataset.testid = 'conversation-view';
    main.dataset.cascadeId = '${id}';
    const split = document.createElement('div');
    split.dataset.testid = 'aux-pane-split';
    split.style.cssText = 'display:flex;height:460px;align-items:end;gap:12px';
    main.before(split);
    split.append(main);
    main.style.cssText = 'flex:1;min-width:0;height:100%;display:flex;align-items:end';
    const side = document.createElement('aside');
    side.dataset.testid = 'side-question-tab-content';
    side.style.cssText = 'order:1;width:310px';
    const view = document.createElement('div');
    view.dataset.testid = 'side-question-tab-conversation';
    view.dataset.cascadeId = '${otherId}';
    const input = document.createElement('div');
    input.dataset.testid = 'side-question-tab-composer';
    input.dataset.sidePanelComposer = '';
    const clone = document.getElementById('composer').cloneNode(true);
    clone.querySelector('#easyag-context-monitor')?.remove();
    clone.removeAttribute('id');
    clone.querySelector('#actions').removeAttribute('id');
    clone.lastElementChild.style.cssText = 'display:flex;gap:6px;height:32px';
    clone.querySelector('#send').id = 'side-send';
    input.append(clone);
    side.append(view, input);
    split.prepend(side);
  })()`);
  await layout();
  assert.deepEqual(await snapshot(), expected, 'Opening Side Question must leave the main composer rings in place');
  const before = await evaluate('calls.length');
  await evaluate(`(() => {
    const side = document.querySelector('aside');
    side.querySelector('[data-testid="model-selector-trigger"]').textContent = 'Claude Sonnet';
    const editor = side.querySelector('[contenteditable]');
    editor.focus();
    editor.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}));
    side.querySelector('#side-send').click();
    side.style.width = '375px';
  })()`);
  await sleep(1300);
  assert.deepEqual(await snapshot(), expected, 'Side panel focus, model changes and resizing leave the main readings intact');
  assert.equal(await evaluate('calls.length'), before, 'Side Question does not schedule a main conversation sample');
  await evaluate("document.getElementById('send').click()");
  for (let i = 0; i < 40 && await evaluate('calls.length') === before; i++) await sleep(75);
  assert.deepEqual(await evaluate(`calls.slice(${before}).map(call => call.conversationId ?? call.type)`),
    [id, 'quota-metrics'], 'Main send still refreshes both feeds while the sidebar is open');
  await checkSettingsTranslations(evaluate);
  await evaluate(`document.getElementById('easyag-context-monitor').shadowRoot.getElementById('quota-trigger').click()`);
  assert.ok(await evaluate(`(() => {
    const ring = document.getElementById('easyag-context-monitor');
    const box = ring.shadowRoot.getElementById('quota-details').getBoundingClientRect();
    return box.width > 200 && box.right < document.querySelector('aside').getBoundingClientRect().left;
  })()`), 'Quota details remain inside the main pane');
  await evaluate(`document.getElementById('easyag-context-monitor').shadowRoot.getElementById('quota-close').click();
    document.querySelector('[data-testid="conversation-view"]').hidden = true;`);
  for (let i = 0; i < 40 && (await snapshot()).count; i++) await sleep(75);
  assert.equal((await snapshot()).count, 0, 'A lone side input never receives the main conversation readings');
  await evaluate(`(() => {
    const main = document.querySelector('[data-testid="conversation-view"]');
    main.hidden = false;
    const box = document.getElementById('composer');
    box.replaceWith(box.cloneNode(true));
  })()`);
  await layout();
  assert.deepEqual(await snapshot(), expected, 'Replacing the main composer remounts its own readings');
  await evaluate(`(() => {
    const main = document.querySelector('[data-testid="conversation-view"]');
    main.removeAttribute('style');
    main.removeAttribute('data-testid');
    main.removeAttribute('data-cascade-id');
    main.parentElement.replaceWith(main);
  })()`);
  await layout();
  assert.equal(await evaluate("document.querySelectorAll('#easyag-context-monitor').length"), 1);
  console.log('PASS: opening, focusing, resizing and closing Side Question preserves only the main conversation rings');
}

async function checkSettingsTranslations(evaluate) {
  const dictionary = loadDictionary(path.resolve(__dirname, '..'));
  const result = await evaluate(`(async () => {
    const root = document.createElement('section');
    root.innerHTML = '<nav><button>Preferences</button><button>Agent</button><button title="System"><span>System</span></button>'
      + '<div role="listbox"><span role="option">System</span></div></nav>'
      + '<div><button>Light</button><button>Dark</button><button role="tab">System</button></div>'
      + '<div><div>Preferences</div><div>Agent</div><div><span>System</span></div></div>'
      + '<code>Agent</code><div data-testid="message-content">System</div>';
    document.body.appendChild(root);
    const original = root.outerHTML;
    const renderer = (${installI18n.toString()})(window,document,${JSON.stringify(dictionary)},true);
    const heading = document.createElement('h2');
    heading.textContent = 'System';
    root.appendChild(heading);
    await Promise.resolve();
    const values = [...root.querySelectorAll('nav button, [role=option], [role=tab], div > div > span, code, [data-testid], h2')]
      .map(item => item.textContent);
    values.push(root.querySelector('[title]').title);
    renderer.dispose();
    values.push(heading.textContent);
    heading.remove();
    values.push(root.outerHTML === original);
    root.remove();
    return values;
  })()`);
  assert.deepEqual(result, ['偏好设置', '智能体', '系统', '跟随系统', '跟随系统', '系统', 'Agent', 'System', '系统', '系统', 'System', true]);
  console.log('PASS: settings sections, theme picker, dynamic heading, ignored content and localization rollback');
}

async function main() {
  const executable = process.argv.slice(2).find(arg => arg !== '--ide');
  const ide = process.argv.includes('--ide');
  if (!executable || !fs.existsSync(executable)) throw new Error('Supply an installed Chromium executable');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-context-browser-'));
  const html = `<!doctype html><html><head><meta charset="utf-8">${ide ? '<meta http-equiv="Content-Security-Policy" content="require-trusted-types-for &apos;script&apos;; trusted-types &apos;none&apos;">' : ''}<style>
    body{background:#202124;color:#eee;font:13px system-ui;padding:40px;margin:0}
    .composer{width:min(650px,100%);border:1px solid #555;padding:10px;box-sizing:border-box}
    [contenteditable]{height:80px;background:transparent}#actions{display:flex;flex-direction:row;align-items:center;gap:6px;height:32px}
    button{white-space:nowrap;background:#333;color:#eee;border:1px solid #555;padding:5px}#send{margin-left:auto}
  </style></head><body><div class="antigravity-agent-side-panel"><div class="composer" id="${ide ? 'antigravity.agentSidePanelInputBox' : 'composer'}"><div contenteditable="true" role="textbox">Synthetic host; no real conversation.</div>
  <div id="actions"><button data-testid="model-selector-trigger">Gemini 4 Argon</button><button id="send">Send</button></div></div></div>
  <script>window.calls=[];window.sample=(event)=>({conversationId:event.conversationId??null,state:event.conversationId?'live':'unavailable',sampledAt:Date.now(),context:event.conversationId?{usedTokens:110000,maxTokens:256000,usedFraction:110000/256000,model:'Gemini 4 Argon',endpointModel:'gemini-3.8-flash-k'}:null,speed:event.conversationId?{tokensPerSecond:52,ttftSeconds:0.7,basis:'response',model:'Gemini 4 Argon',endpointModel:'gemini-3.8-flash-k'}:null,quota:{state:'live',source:'summary',groups:[{id:'gemini-argon',displayName:'Gemini 4 Argon',family:'gemini',modelKeys:['Gemini 4 Argon'],buckets:[{id:'session',window:'5h',displayName:'5-hour limit',remainingFraction:0.82},{id:'weekly',window:'weekly',displayName:'Weekly limit',remainingFraction:0.67,resetAt:'2030-01-02T00:00:00Z'}]}]}});
  window.ideOwner={props:{cascadeId:'${id}'}};
  if (${ide}) document.querySelector('.antigravity-agent-side-panel').__k={__k:[{__e:document.getElementById('antigravity.agentSidePanelInputBox'),__:ideOwner}]};
  window.setRings = options => (${installContextWidget.toString()})(window,document,options,event=>{calls.push(event);queueMicrotask(()=>window.__easyagContext?.receive(event.requestId,sample(event)));},${ide ? `(win,doc)=>(${currentConversationId.toString()})(win,doc,'ide')` : 'undefined'},'fixture-binding');setRings({context:true,quota:true});</script></body></html>`;
  const server = http.createServer((_, response) => { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(html); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = spawn(executable, ['--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--no-first-run', '--disable-default-apps', '--disable-extensions', '--no-proxy-server', `--user-data-dir=${profile}`, 'about:blank'],
  { windowsHide: true, stdio: 'ignore' });
  let socket;
  try {
    let port;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]); break; }
      catch { await sleep(100); }
    }
    assert.ok(port, 'Browser debug endpoint starts');
    const target = await waitForBrowserPage(port, browser);
    socket = await new CdpConnection(target.webSocketDebuggerUrl).open();
    const evaluate = async expression => {
      const result = await socket.command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result?.value;
    };
    await socket.command('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
    const fixtureFile = path.join(profile, 'workbench.html');
    const widget = "document.getElementById('easyag-context-monitor').shadowRoot";
    const checkQuota = async () => {
      const meter = widget + ".getElementById('quota-trigger')";
      assert.match(await evaluate(meter + ".getAttribute('aria-label')"), /5 小时额度剩余 82%.*周额度剩余 67%/);
      assert.equal(await evaluate(widget + ".getElementById('quota-value').textContent"), '67');
      assert.equal(await evaluate(`getComputedStyle(${meter}).color`), 'rgb(22, 163, 74)');
      assert.equal(await evaluate(`getComputedStyle(${widget}.getElementById('quota-value')).fill`), 'rgb(22, 163, 74)');
      assert.equal(await evaluate(`getComputedStyle(${meter}.querySelector('.legacy-arc')).display`), 'none');
      for (const [kind, offset, upper] of [['5h', 18, true], ['weekly', 33, false]]) {
        const arc = widget + `.getElementById('quota-${kind}-fill')`;
        assert.equal(await evaluate(arc + ".getAttribute('stroke-dashoffset')"), String(offset));
        assert.equal(await evaluate(arc + '.pathLength.baseVal'), 100);
        assert.equal(await evaluate(`getComputedStyle(${arc}).stroke`), 'rgb(22, 163, 74)');
        assert.equal(await evaluate(`${arc}.getPointAtLength(${arc}.getTotalLength() / 2).y < 12`), upper);
        assert.notEqual(await evaluate(`getComputedStyle(${arc}).display`), 'none');
      }
    };
    if (ide) fs.writeFileSync(fixtureFile, html);
    if (!ide) {
      await socket.command('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
      for (let attempt = 0; attempt < 50; attempt++) {
        if (await evaluate("Boolean(document.getElementById('easyag-context-monitor'))")) break;
        await sleep(100);
      }
      assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('context-value').textContent"), '—');
      assert.equal(await evaluate('calls.length'), 1, 'A new conversation requests quota statistics without a conversation ID');
      assert.equal(await evaluate('calls[0].type'), 'quota-metrics');
      await checkQuota();
      await checkSettingsTranslations(evaluate);
    }
    await socket.command('Page.navigate', { url: ide ? pathToFileURL(fixtureFile).href : `http://127.0.0.1:${server.address().port}/c/${id}` });
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await evaluate("Boolean(document.getElementById('easyag-context-monitor'))")) break;
      await sleep(100);
    }
    assert.equal(await evaluate('document.characterSet'), 'UTF-8');
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('context-value').textContent"), '43');
    await checkQuota();
    if (ide) assert.equal(await evaluate("(()=>{try{document.createElement('div').innerHTML='';return false}catch(error){return error instanceof TypeError}})()"), true, 'Fixture must enforce Trusted Types');
    assert.doesNotMatch(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('strip').textContent"), /上下文|风险/);
    const layout = await evaluate("(()=>{const n=document.getElementById('easyag-context-monitor');n.style.display='flex';const b=n.shadowRoot.getElementById('trigger');return {hidden:n.hidden,node:n.getBoundingClientRect().toJSON(),button:b.getBoundingClientRect().toJSON(),scroll:b.scrollWidth,controls:[...document.querySelectorAll('#actions button')].map(c=>({rect:c.getBoundingClientRect().toJSON(),scroll:c.scrollWidth,width:c.clientWidth}))};})()");
    assert.equal(layout.hidden, false, JSON.stringify(layout));
    const nativeHit = "(()=>{const b=document.getElementById('send'),r=b.getBoundingClientRect();return document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===b;})()";
    assert.equal(await evaluate(nativeHit), true);
    if (!ide) await checkSideQuestion(evaluate);
    const beforeSend = await evaluate('calls.length');
    await evaluate("document.getElementById('send').click()");
    await sleep(2200);
    assert.ok(await evaluate('calls.length') > beforeSend, 'Sending a message refreshes usage');
    assert.equal(await evaluate('calls.at(-1).forceQuota'), true);
    await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('trigger').click()");
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('details').matches(':popover-open')"), true);
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('speed').textContent"), '52.0 tok/s');
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('endpoint').textContent"), 'gemini-3.8-flash-k');
    await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('close').click();document.getElementById('easyag-context-monitor').shadowRoot.getElementById('quota-trigger').click()");
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('quota-details').matches(':popover-open')"), true);
    assert.match(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('quota-body').textContent"), /Weekly limit/);
    assert.match(await evaluate(widget + ".getElementById('quota-body').textContent"), /5-hour limit/);
    if (!ide) {
      await evaluate(`document.body.dataset.testid='aux-pane-split';
        document.querySelector('.antigravity-agent-side-panel').style.cssText='width:380px;height:440px;margin-left:60px'`);
      await sleep(350);
      for (const [trigger, card, width] of [['quota-trigger', 'quota-details', 380], ['trigger', 'details', 300]]) {
        await evaluate(`document.querySelector('.antigravity-agent-side-panel').style.width='${width}px'`);
        await sleep(350);
        if (await evaluate(`${widget}.getElementById('${card}').hidden`)) await evaluate(`${widget}.getElementById('${trigger}').click()`);
        const bounds = await evaluate(`(() => {
          const pane = document.querySelector('.antigravity-agent-side-panel').getBoundingClientRect();
          const box = ${widget}.getElementById('${card}').getBoundingClientRect();
          return [box.width, box.left - pane.left, pane.right - box.right, box.top - pane.top, pane.bottom - box.bottom];
        })()`);
        assert.ok(bounds[0] > 200 && bounds.slice(1).every(gap => gap >= 7), JSON.stringify(bounds));
      }
      await evaluate(`${widget}.getElementById('close').click(); delete document.body.dataset.testid;
        document.querySelector('.antigravity-agent-side-panel').removeAttribute('style')`);
      await sleep(350);
    }
    await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('quota-close').click()");
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('details').hidden"), true);
    await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('trigger').click();document.getElementById('send').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,composed:true}))");
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('details').hidden"), true);
    await evaluate("(()=>{const n=document.getElementById('easyag-context-monitor'),r=n.getBoundingClientRect(),b=document.createElement('button');b.id='floating-host-control';b.textContent='Host';b.style.cssText='position:fixed;z-index:99999;left:'+r.left+'px;top:'+r.top+'px;width:'+r.width+'px;height:'+r.height+'px';document.body.appendChild(b);})()");
    await sleep(1200);
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').hidden"), true, 'A visible floating native control wins over the indicators');
    await evaluate("document.getElementById('floating-host-control').remove()"); await sleep(1200);
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').hidden"), false);
    await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('trigger').click();document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))");
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('details').hidden"), true);
    await socket.command('Emulation.setDeviceMetricsOverride', { width: 260, height: 500, deviceScaleFactor: 1, mobile: false });
    await sleep(1200);
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').hidden"), true);
    assert.equal(await evaluate(nativeHit), true, 'Hidden widget does not intercept Send');
    await socket.command('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
    await sleep(1200);
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').hidden"), false);
    await evaluate(ide ? `window.ideOwner.props.cascadeId='${otherId}'` : `history.pushState({},'', '/c/${otherId}')`); await sleep(1200);
    assert.equal(await evaluate('calls.at(-1).conversationId'), otherId);
    await evaluate('setRings({quota:true,context:false})');
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('trigger')"), null);
    await checkQuota();
    await evaluate('setRings({context:true,quota:false})');
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('quota-trigger')"), null);
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('context-value').textContent"), '43');
    await evaluate('setRings({context:false,quota:false})');
    assert.equal(await evaluate("Boolean(document.getElementById('easyag-context-monitor'))"), false);
    assert.equal(await evaluate(nativeHit), true);
    console.log(`PASS: ${ide ? 'IDE Trusted Types and same-URL switching' : 'desktop routing'}, context ring, details, close/reopen, Escape/outside click, narrow recovery, native hit targets and cleanup`);
  } finally {
    if (socket) { try { await socket.command('Browser.close'); } catch { /* Browser may already be closed. */ } socket.close(); }
    if (browser.exitCode === null) browser.kill();
    await new Promise(resolve => server.close(resolve));
    // Browser profiles are retained in the system temporary directory if Chromium still owns files.
    if (path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(profile).startsWith('easyag-context-browser-')) {
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Browser may still own this task-created profile. */ }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
