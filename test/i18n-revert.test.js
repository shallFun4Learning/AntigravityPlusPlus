const assert = require('node:assert/strict');
const { loadDictionary, installI18n } = require('../features/i18n');
const path = require('node:path');
const dictionary = loadDictionary(path.resolve(__dirname, '..'));
assert.ok(Object.keys(dictionary).length > 3000);

// Exercise the renderer function shipped by CDP, rather than a second implementation.
const callbacks = [];
class Observer {
  constructor(callback) { this.callback = callback; callbacks.push(this); }
  observe() { this.active = true; }
  disconnect() { this.active = false; }
}
class Element {
  constructor(attributes = {}, ignored = false) {
    this.nodeType = 1;
    this.attributes = { ...attributes };
    this.isConnected = true;
    this.ignored = ignored;
  }
  closest() { return this.ignored ? this : null; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  setAttribute(name, value) { this.attributes[name] = value; }
}
const text = (value, parent) => ({ nodeType: 3, nodeValue: value, parentElement: parent, isConnected: true });
const body = new Element();
const input = new Element({ placeholder: 'Search...' });
const code = new Element({}, true);
const nodes = [text('  About  ', body), text('About', code), text('用户自己的中文', body)];
body.querySelectorAll = () => [input];
const document = {
  body, documentElement: body,
  createTreeWalker() {
    let index = -1;
    return { nextNode() { index++; return index < nodes.length; }, get currentNode() { return nodes[index]; } };
  }
};
const timers = new Set();
const window = { MutationObserver: Observer, NodeFilter: { SHOW_TEXT: 4 },
  setTimeout(callback) { timers.add(callback); return callback; },
  clearTimeout(callback) { timers.delete(callback); } };

for (let index = 0; index < 5; index++) {
  installI18n(window, document, dictionary, true);
  assert.equal(nodes[0].nodeValue, '  关于  ');
  assert.equal(nodes[1].nodeValue, 'About', 'Code and editable content must not be translated');
  assert.equal(input.getAttribute('placeholder'), dictionary['Search...']);
  installI18n(window, document, dictionary, false);
  assert.equal(nodes[0].nodeValue, '  About  ', 'Original whitespace must survive repeated toggles');
  assert.equal(input.getAttribute('placeholder'), 'Search...');
  assert.equal(nodes[2].nodeValue, '用户自己的中文');
  assert.equal(callbacks.filter(observer => observer.active).length, 0);
}

installI18n(window, document, dictionary, true);
nodes[0].nodeValue = 'host changed this text';
input.setAttribute('placeholder', 'host changed this placeholder');
installI18n(window, document, dictionary, false);
assert.equal(nodes[0].nodeValue, 'host changed this text');
assert.equal(input.getAttribute('placeholder'), 'host changed this placeholder');

nodes[0].nodeValue = 'About';
installI18n(window, document, dictionary, true);
nodes[0].nodeValue = 'Search...';
callbacks.at(-1).callback([{ type: 'characterData', target: nodes[0] }]);
assert.equal(nodes[0].nodeValue, dictionary['Search...']);
window.__easyagI18n.dispose();
assert.equal(nodes[0].nodeValue, 'Search...', 'Restore the latest host text after dynamic changes');

const vm = require('node:vm');
const quotaText = 'You have used some of your weekly limit, it will fully refresh in 5 days, 1 hour.';
const dynamicNodes = [text(quotaText, body), text('2 active conversations', body),
  text(quotaText, code), text('You have used some of your weekly limit, it will fully refresh in unknown.', body)];
nodes.push(...dynamicNodes);
installI18n(window, document, dictionary, true);
assert.equal(dynamicNodes[0].nodeValue, '你已使用部分每周额度，将在 5 天、1 小时后完全恢复。');
assert.equal(dynamicNodes[1].nodeValue, '2 个进行中的对话');
assert.equal(dynamicNodes[2].nodeValue, quotaText, 'Code remains untouched even for known UI patterns');
assert.equal(dynamicNodes[3].nodeValue, 'You have used some of your weekly limit, it will fully refresh in unknown.');
dynamicNodes[0].nodeValue = 'You have used some of your 5-hour limit, it will fully refresh in 3 hours, 4 minutes.';
callbacks.at(-1).callback([{ type: 'characterData', target: dynamicNodes[0] }]);
assert.equal(dynamicNodes[0].nodeValue, '你已使用部分 5 小时额度，将在 3 小时、4 分钟后完全恢复。');
window.__easyagI18n.dispose();
assert.equal(dynamicNodes[0].nodeValue, 'You have used some of your 5-hour limit, it will fully refresh in 3 hours, 4 minutes.');
assert.equal(dynamicNodes[1].nodeValue, '2 active conversations');

const labels = [
  ['Hide from Sidebar', '从侧边栏隐藏'],
  ['Inbox', '收件箱'],
  ['Agent', '智能体'],
  ['Needs review', '待审核'],
  ['Mute Tab', '将标签页静音'],
  ['Unmute Tab', '取消标签页静音'],
  ['Show tool arguments', '显示工具参数'],
  ['Hide tool arguments', '隐藏工具参数'],
  ['Fork in Current Folder', '在当前文件夹中派生对话'],
  ['Fork in New Git Worktree', '在新 Git 工作树中派生对话'],
  ['2/5 steps. Show plan', '2/5 步 · 显示计划'],
  ['2/5 steps', '2/5 步'],
  ['Turn 2 of 7', '第 2/7 轮'],
  ['Load older messages, showing 12 of 121', '加载更早的消息（已显示 12/121 条）'],
  ['  Project: 博士开题 $& $1  ', '  项目：博士开题 $& $1  '],
  ['Project: line\nbreak', 'Project: line\nbreak'],
  ['Project: ' + 'x'.repeat(81), 'Project: ' + 'x'.repeat(81)],
  ['Turn 1 of 2 more', 'Turn 1 of 2 more']
];
const controls = labels.map(([original]) => text(original, body));
const ignoredLabel = text('Project: private', code);
nodes.push(...controls, ignoredLabel);
input.setAttribute('aria-label', 'Project: $&');
input.setAttribute('title', '1/2 steps. Show plan');
installI18n(window, document, dictionary, true);
assert.deepEqual(controls.map(control => control.nodeValue), labels.map(([, expected]) => expected));
assert.equal(ignoredLabel.nodeValue, 'Project: private');
assert.equal(input.getAttribute('aria-label'), '项目：$&');
assert.equal(input.getAttribute('title'), '1/2 步 · 显示计划');
input.setAttribute('title', '2/2 steps');
callbacks.at(-1).callback([{ type: 'attributes', target: input }]);
assert.equal(input.getAttribute('title'), '2/2 步');
window.__easyagI18n.dispose();
assert.deepEqual(controls.map(control => control.nodeValue), labels.map(([original]) => original));
assert.equal(input.getAttribute('aria-label'), 'Project: $&');
assert.equal(input.getAttribute('title'), '2/2 steps');

const section = new Element({ title: 'System' });
section.previousElementSibling = { textContent: '智能体' };
const systemHeader = text(' System ', section);
const themeOption = text('System', body);
nodes.push(systemHeader, themeOption);
installI18n(window, document, dictionary, true);
callbacks.at(-1).callback([{ type: 'attributes', target: section }]);
assert.equal(systemHeader.nodeValue, ' 系统 ');
assert.equal(section.getAttribute('title'), '系统');
assert.equal(themeOption.nodeValue, '跟随系统');
window.__easyagI18n.dispose();
assert.equal(systemHeader.nodeValue, ' System ');
assert.equal(section.getAttribute('title'), 'System');
assert.equal(themeOption.nodeValue, 'System');

installI18n(window, document, dictionary, true);
const branch = new Element({}, true);
branch.querySelectorAll = () => { throw new Error('An ignored subtree should never be scanned'); };
const observer = callbacks.at(-1);
observer.callback([{ type: 'childList', addedNodes: [branch], removedNodes: [] }]);
assert.equal(timers.size, 0);
const removed = text('About', body);
observer.callback([{ type: 'characterData', target: removed }]);
assert.equal(removed.nodeValue, '关于');
removed.isConnected = false;
const removal = [{ type: 'childList', addedNodes: [], removedNodes: [removed] }];
observer.callback(removal);
observer.callback(removal);
assert.equal(timers.size, 1, 'Removal batches share one cleanup');
const cleanup = [...timers][0];
timers.delete(cleanup);
cleanup();
observer.callback(removal);
window.__easyagI18n.dispose();
assert.equal(removed.nodeValue, '关于', 'Disconnected translations have been released');
assert.equal(timers.size, 0, 'Disposal cancels pending cleanup');

const { rendererSource, disposeSource } = require('../adapters/desktop/renderer');
const mounts = [];
const frameWindow = { MutationObserver: Observer, NodeFilter: { SHOW_TEXT: 4 } };
frameWindow.top = frameWindow;
const frameDocument = { ...document, readyState: 'loading', addEventListener(name, callback) { mounts.push(callback); } };
const context = { window: frameWindow, document: frameDocument, clearTimeout };
nodes[0].nodeValue = 'About';
vm.runInNewContext(rendererSource({ About: '关于' }, { enableI18n: true, riskAdvisor: false }, 'testBinding'), context);
assert.equal(nodes[0].nodeValue, 'About', 'Preloads must wait for the DOM');
vm.runInNewContext(rendererSource({ About: '关于' }, { enableI18n: false, riskAdvisor: false }, 'testBinding'), context);
for (const mount of mounts) mount();
assert.equal(nodes[0].nodeValue, 'About', 'An older delayed mount must not overwrite newer settings');
frameDocument.readyState = 'complete';
vm.runInNewContext(rendererSource({ About: '关于' }, { enableI18n: true, riskAdvisor: false }, 'testBinding'), context);
assert.equal(nodes[0].nodeValue, '关于');
vm.runInNewContext(disposeSource, context);
assert.equal(nodes[0].nodeValue, 'About');
console.log('PASS: actual i18n renderer — toggles, attributes, editable/code exclusion and host changes');
