import assert from 'node:assert/strict';
import { EventEmitter as NativeEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const require = createRequire(import.meta.url);
const [rootArg, inputOverride, thirdOverride, mode = 'candidate', tempParent = os.tmpdir()] = process.argv.slice(2);
const packageRoot = rootArg || path.dirname(require.resolve('chrome-devtools-mcp/package.json'));
const url = relative => pathToFileURL(path.join(packageRoot, relative)).href;
const overrides = new Map();
if (inputOverride) overrides.set(url('build/src/tools/input.js'), inputOverride);
if (thirdOverride) overrides.set(url('build/src/third_party/index.js'), thirdOverride);
registerHooks({ load(specifier, context, nextLoad) { const p = overrides.get(specifier); return p ? { format: 'module', source: readFileSync(p, 'utf8'), shortCircuit: true } : nextLoad(specifier, context); } });
const [{ uploadFile }, { ToolHandler }, { TaskRunner }, { CdpPage, ElementHandle, Deferred }] = await Promise.all([
  import(url('build/src/tools/input.js')), import(url('build/src/ToolHandler.js')), import(url('build/src/utils/TaskRunner.js')), import(url('build/src/third_party/index.js')),
]);
const work = await fs.mkdtemp(path.join(tempParent, 'mcp-upload-'));
const fifo = path.join(work, 'pipe');
const regular = path.join(work, 'real.txt');
const symlink = path.join(work, 'link');
await fs.writeFile(regular, 'genuine upload bytes\n');
await fs.symlink(regular, symlink);
await run('/usr/bin/mkfifo', [fifo]);
const handles = [];
const nativeOpen = fs.open.bind(fs);
fs.open = async (...args) => { const file = await nativeOpen(...args); handles.push(file); if (delayOpen) await new Promise(r => setTimeout(r,150)); return file; };
let released = 0, ordinary = [], validations = [], blockBrowser = false, blockReceiver = false, delayOpen = false, remoteLive = 0;
let delayTransfer = 0, delayFinal = 0, delayFinalReply = 0, timeline = {};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const never = () => new Promise(() => {});
class InputElement { constructor() { this.type = 'file'; this.multiple = true; this.files = []; this.events = []; } dispatchEvent(event) { this.events.push(event.type); } }
class DataTransferValue { constructor() { this.files = []; this.items = { add: file => this.files.push(file) }; } }
// The real package handler/queue run against host filesystem objects; only the browser remote-handle boundary is adapted.
Uint8Array.fromBase64 ??= value => new Uint8Array(Buffer.from(value, 'base64'));
globalThis.HTMLInputElement = InputElement;
globalThis.DataTransfer = DataTransferValue;
const element = new InputElement();
const nextElement = new InputElement();
let chooserState;
const unwrap = x => x instanceof Remote ? x.value : x;
class Remote { constructor(value) { this.value = value; this.closed = false; remoteLive++; } async evaluate(fn, ...args) { if (blockReceiver && this.value?.writer && fn.toString().includes("writer.write")) await sleep(150); return await fn(this.value, ...args.map(unwrap)); } async dispose() { if (!this.closed) { this.closed = true; remoteLive--; } } [Symbol.dispose]() { void this.dispose(); } [Symbol.asyncDispose]() { return this.dispose(); } }
function elementHandle(targetElement = element) { const h = new Remote(targetElement); h.evaluate = async (fn, ...args) => { if (blockBrowser) return await never(); const final = fn.toString().includes('element.files ='); if (final) { timeline.finalDispatched = performance.now(); await sleep(delayFinal); } try { const value = await fn(targetElement, ...args.map(unwrap)); if (final) { timeline.finalExecuted = performance.now(); await sleep(delayFinalReply); } return value; } finally { if (final) timeline.finalSettled = performance.now(); } }; h.evaluateHandle = async (fn, ...args) => { const transfer = fn.toString().includes('new DataTransfer()'); if (transfer) { timeline.creationDispatched = performance.now(); await sleep(delayTransfer); } try { return new Remote(await fn(targetElement, ...args.map(unwrap))); } finally { if (transfer) timeline.creationSettled = performance.now(); } }; h.uploadFile = async (...files) => { if (targetElement === nextElement) chooserState.nextUpload = performance.now(); ordinary.push(files); };
  if (chooserState && targetElement === element) {
    h.frame = chooserState.frame;
    h.click = async (options = {}) => { chooserState.clickSignal = options.signal; chooserState.clickStarted = performance.now(); try { await sleep(chooserState.clickMs); if (chooserState.clickFailure) throw Error('injected click failure'); } finally { chooserState.clickSettled = performance.now(); } };
    h.asLocator = () => ElementHandle.prototype.asLocator.call(h).setTimeout(chooserState.locatorMs).setEnsureElementIsInTheViewport(false).setWaitForEnabled(false).setWaitForStableBoundingBox(false);
  } else h.asLocator = () => ({ click: async () => {} }); return h; }
const runner = new TaskRunner();
const queue = runner.createQueue();
const page = { id: 1, init: async () => {}, throwIfDialogOpen() {}, getElementByUid: async uid => elementHandle(uid === 'next' ? nextElement : element), pptrPage: { waitForFileChooser: async () => { throw Error('unexpected chooser'); } }, isClosed: () => false, getDialog: () => undefined };
const context = { taskQueue: queue, pageTaskQueue: () => queue, ensureBrowser: async () => ({ process: () => null, wsEndpoint: () => 'wss://browser.invalid' }), consumeReconnectNotice: () => false, getSelectedMcpPage: () => page, getPageById: () => page, validatePath: async p => { const resolved = path.resolve(p); if (!resolved.startsWith(work + path.sep)) throw Error('outside test authority'); validations.push(resolved); return resolved; }, getDevToolsData: async () => undefined, getSelectedMcpPageUrl: () => 'about:blank' };
const definition = uploadFile({ pageIdRouting: true });
const config = { resolved: { categoryInput: true, pageIdRouting: true } };
const owner = new ToolHandler(definition, config, async () => context, () => { throw Error('unexpected browser abandonment'); });
const args = p => ({ uid: 'file', pageId: 1, localFilePaths: [p], mimeTypes: ['text/plain'], transferTimeoutMs: 80 });
const text = result => result.content.map(x => x.text || '').join('\n');
const assertClosed = () => { assert.ok(handles.every(h => h.fd === -1), 'all acquired real descriptors closed'); assert.equal(remoteLive, 0, 'all returned remote handles disposed'); };
const bounded = (promise, ms = 1500) => Promise.race([promise, new Promise((_, reject) => { const t=setTimeout(() => reject(Error('external proof deadline')),ms); t.unref(); })]);

async function lifetimeCase(name, creationMs, finalMs, replyMs, before = false) {
  element.files = []; element.events = []; timeline = {};
  delayTransfer = creationMs; delayFinal = finalMs; delayFinalReply = replyMs;
  const began = performance.now(); let settled = false, queued = false;
  const active = owner.handle({ ...args(regular), transferTimeoutMs: 200 }).then(value => { settled = true; timeline.hostSettled = performance.now(); return value; });
  await sleep(220);
  const next = queue.scheduleTask().then(guard => { queued = true; timeline.queueAcquired = performance.now(); guard[Symbol.dispose](); });
  await sleep(5);
  const atDeadline = { handlerSettled: settled, queueAcquired: queued, events: [...element.events] };
  const result = await bounded(active); await bounded(next); released++;
  await sleep(Math.max(0, began + Math.max(creationMs + finalMs + replyMs, 300) + 60 - performance.now()));
  delayTransfer = 0; delayFinal = 0; delayFinalReply = 0;
  if (before) {
    assert.equal(result.isError, true); assert.match(text(result), /timed out/);
    assert.equal(atDeadline.handlerSettled, true); assert.equal(atDeadline.queueAcquired, true);
    if (finalMs) assert.deepEqual(element.events, ['input', 'change'], 'baseline mutates after its queue release');
  } else {
    assert.equal(atDeadline.handlerSettled, false, 'uncertain browser operation must still own the queue');
    assert.equal(atDeadline.queueAcquired, false, 'another operation cannot overlap an unsettled transaction');
    if (replyMs) { assert.ok(!result.isError, text(result)); assert.deepEqual(element.events, ['input', 'change']); }
    else { assert.equal(result.isError, true); assert.match(text(result), /timed out/); assert.deepEqual(element.events, []); assert.deepEqual(element.files, []); }
  }
  assertClosed();
  return { name, declaredMs: 200, creationMs, finalMs, replyMs, atDeadline, resultError: !!result.isError, events: [...element.events], elapsedMs: performance.now()-began, timeline: Object.fromEntries(Object.entries(timeline).map(([k,v]) => [k,v-began])), queueReleased: true, descriptorsClosed: true };
}
async function chooserProtocol(state) {
  const connection = new NativeEmitter();
  const manager = new NativeEmitter();
  manager.getChildTargets = () => []; manager.isUrlAllowed = () => true;
  const browser = { isNetworkEnabled: () => false, connected: true };
  const tab = { _getTargetInfo: () => ({ targetId: 'tab' }), _isClosedDeferred: Deferred.create() };
  const tabClient = new NativeEmitter(); tabClient.target = () => tab;
  const target = { _targetManager: () => manager, browser: () => browser, _targetId: 'frame' };
  const client = new NativeEmitter();
  client.parentSession = () => tabClient; client.connection = () => connection; client.target = () => target; client.id = () => 'host-proof';
  client.send = async method => {
    assert.equal(method, 'Page.setInterceptFileChooserDialog');
    state.waitStarted = performance.now();
    if (state.lateChooser) {
      setTimeout(() => client.emit('Page.fileChooserOpened', { frameId: 'frame', backendNodeId: 1, mode: 'selectSingle' }), 5);
      await sleep(state.enableMs);
    }
  };
  const actual = new CdpPage(client, target);
  client.emit('Page.frameNavigated', { frame: { id: 'frame', loaderId: 'loader', url: 'about:blank', securityOrigin: '', mimeType: 'text/html' }, type: 'Navigation' });
  await sleep(0);
  state.frame = actual.mainFrame();
  for (const world of Reflect.ownKeys(state.frame.worlds).map(key => state.frame.worlds[key])) {
    world.adoptBackendNode = async () => ({
      move: () => ({ evaluate: async fn => { state.cancelStarted = performance.now(); await sleep(30); try { return await fn(element); } finally { state.cancelSettled = performance.now(); } } }),
      [Symbol.dispose]() {},
    });
  }
  const wait = actual.waitForFileChooser.bind(actual);
  actual.waitForFileChooser = async options => { state.waitSignal = options.signal; try { return await wait(options); } finally { state.waitSettled = performance.now(); } };
  return actual;
}
async function chooserCase(name, before = false) {
  const lateChooser = name === 'click-failure-before-chooser';
  chooserState = { lateChooser, enableMs: 300, clickMs: lateChooser ? 40 : 300, clickFailure: lateChooser, locatorMs: lateChooser ? 110 : 1000 };
  const state = chooserState, began = performance.now();
  element.type = 'button'; element.events = []; nextElement.type = 'file';
  const previousPage = page.pptrPage;
  page.pptrPage = await chooserProtocol(state);
  let settled = false, successorSettled = false;
  const active = owner.handle({ ...args(regular), transferTimeoutMs: 200 }).then(value => { settled = true; state.hostSettled = performance.now(); return value; });
  await sleep(lateChooser ? 150 : 220);
  const successor = owner.handle({ uid: 'next', pageId: 1, filePaths: [regular] }).then(value => { successorSettled = true; return value; });
  await sleep(5);
  const atBoundary = { handlerSettled: settled, successorSettled, successorStarted: !!state.nextUpload };
  const result = await bounded(active); const next = await bounded(successor); released++;
  await sleep(Math.max(0, began + 360 - performance.now()));
  assert.equal(result.isError, true); assert.ok(!next.isError, text(next));
  if (before) {
    assert.equal(atBoundary.handlerSettled, true); assert.equal(atBoundary.successorStarted, true);
    assert.ok(state.nextUpload < (lateChooser ? state.waitStarted + state.enableMs : state.clickSettled));
    if (lateChooser) assert.equal(state.cancelSettled, undefined);
  } else {
    assert.equal(atBoundary.handlerSettled, false); assert.equal(atBoundary.successorStarted, false);
    assert.ok(state.nextUpload >= state.clickSettled, 'successor waits for actual dispatched click');
    assert.ok(state.nextUpload >= state.waitSettled, 'successor waits for actual chooser operation');
    assert.equal(state.clickSignal?.aborted, true); assert.equal(state.waitSignal?.aborted, true);
    if (lateChooser) { assert.match(text(result), /injected click failure/); assert.ok(state.cancelSettled); assert.ok(state.nextUpload >= state.cancelSettled); assert.deepEqual(element.events, ['cancel']); }
    else assert.match(text(result), /timed out|exceeded/);
  }
  page.pptrPage = previousPage; element.type = 'file'; chooserState = undefined;
  assertClosed();
  return { name, before, realCdpPage: true, realFileChooser: lateChooser, realLocator: true, atBoundary, error: text(result), cancellationObserved: { click: !!state.clickSignal?.aborted, chooser: !!state.waitSignal?.aborted }, timeline: Object.fromEntries(Object.entries(state).filter(([k,v])=>/Started$|Settled$|Upload$/.test(k)&&typeof v==='number').map(([k,v])=>[k,v-began])), queueReleased: true };
}

try {
  if (mode === 'before') {
    let settled = false, queued = false;
    void owner.handle(args(fifo)).then(() => { settled = true; });
    await new Promise(r => setTimeout(r, 20));
    void queue.scheduleTask().then(g => { queued = true; g[Symbol.dispose](); });
    await new Promise(r => setTimeout(r, 240));
    assert.equal(settled, false); assert.equal(queued, false);
    console.log(JSON.stringify({ mode, genuineFifo: true, writer: false, declaredMs: 80, observedMs: 260, handlerSettled: settled, queuedSettled: queued, externallyTerminated: true }));
    process.exit(0);
  }
  if (mode === 'chooser-before') {
    const outcomes = [await chooserCase('chooser-timeout-before-click', true), await chooserCase('click-failure-before-chooser', true)];
    console.log(JSON.stringify({mode,realToolHandler:true,realTaskRunner:true,openedDescriptors:handles.length,closedDescriptors:handles.filter(h=>h.fd===-1).length,queueReleases:released,outcomes}));
  } else if (mode === 'lifetime-before') {
    const outcomes = [await lifetimeCase('delayed-creation-before', 300, 0, 0, true), await lifetimeCase('delayed-final-before', 100, 150, 0, true)];
    console.log(JSON.stringify({mode,realToolHandler:true,realTaskRunner:true,openedDescriptors:handles.length,closedDescriptors:handles.filter(h=>h.fd===-1).length,queueReleases:released,outcomes}));
  } else {
  const outcomes = [];
  for (const [name, input, message] of [['fifo', fifo, /regular files/], ['symlink', symlink, /ELOOP|symbolic link/i]]) {
    const start = Date.now(); const result = await bounded(owner.handle(args(input)));
    assert.equal(result.isError, true); assert.match(text(result), message);
    const guard = await bounded(queue.scheduleTask()); guard[Symbol.dispose](); released++;
    assertClosed(); outcomes.push({ name, elapsedMs: Date.now()-start, error: text(result), queueReleased: true, descriptorsClosed: true });
  }
  let result = await bounded(owner.handle(args(regular)));
  assert.ok(!result.isError, text(result)); assert.equal(element.files.length, 1); assert.equal(await element.files[0].text(), 'genuine upload bytes\n'); assert.deepEqual(element.events, ['input','change']); assertClosed();
  outcomes.push({name:'regular',bytes:await element.files[0].text(),descriptorsClosed:true});
  blockBrowser = true; const begin = Date.now(); result = await bounded(owner.handle(args(regular))); blockBrowser = false;
  assert.equal(result.isError, true); assert.match(text(result), /timed out/); assert.ok(Date.now()-begin<1000);
  await new Promise(r=>setTimeout(r,20)); const guard=await bounded(queue.scheduleTask());guard[Symbol.dispose]();released++;assertClosed();
  outcomes.push({name:'absolute-deadline',elapsedMs:Date.now()-begin,error:text(result),queueReleased:true,descriptorsClosed:true});
  result = await bounded(owner.handle({uid:'file',pageId:1,filePaths:[regular]}));assert.ok(!result.isError,text(result));assert.deepEqual(ordinary,[[regular]]);assertClosed();
  outcomes.push({name:'ordinary-filePaths',unchanged:true});
  delayOpen=true;let lateSettled=false,lateQueued=false;const lateActive=owner.handle(args(regular)).then(value=>{lateSettled=true;return value});await sleep(100);const lateNext=queue.scheduleTask().then(g=>{lateQueued=true;g[Symbol.dispose]();});await sleep(5);assert.equal(lateSettled,false);assert.equal(lateQueued,false);result=await bounded(lateActive);await bounded(lateNext);delayOpen=false;assert.equal(result.isError,true);assert.match(text(result),/timed out/);assertClosed();released++;outcomes.push({name:'late-real-descriptor',closed:true,queueHeldUntilClosed:true,queueReleased:true});
  blockReceiver=true;result=await bounded(owner.handle(args(regular)));blockReceiver=false;assert.equal(result.isError,true);assert.match(text(result),/timed out/);await new Promise(r=>setTimeout(r,30));assertClosed();const readGuard=await bounded(queue.scheduleTask());readGuard[Symbol.dispose]();released++;outcomes.push({name:'read-transfer-deadline',closed:true,queueReleased:true});
  outcomes.push(await lifetimeCase('delayed-creation',300,0,0), await lifetimeCase('delayed-final',100,150,0), await lifetimeCase('committed-late-reply',0,0,300));
  outcomes.push(await chooserCase('chooser-timeout-before-click'), await chooserCase('click-failure-before-chooser'));
  assert.ok(validations.includes(fifo)&&validations.includes(regular)&&validations.includes(symlink));
  console.log(JSON.stringify({mode,genuineFifo:true,writer:false,realToolHandler:true,realTaskRunner:true,openedDescriptors:handles.length,closedDescriptors:handles.filter(h=>h.fd===-1).length,queueReleases:released,outcomes}));
  }
} finally { fs.open=nativeOpen; await fs.rm(work,{recursive:true,force:true}); }
