import assert from 'node:assert/strict';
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
const [{ uploadFile }, { ToolHandler }, { TaskRunner }] = await Promise.all([
  import(url('build/src/tools/input.js')), import(url('build/src/ToolHandler.js')), import(url('build/src/utils/TaskRunner.js')),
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
const never = () => new Promise(() => {});
class InputElement { constructor() { this.type = 'file'; this.multiple = true; this.files = []; this.events = []; } dispatchEvent(event) { this.events.push(event.type); } }
class DataTransferValue { constructor() { this.files = []; this.items = { add: file => this.files.push(file) }; } }
// The real package handler/queue run against host filesystem objects; only the browser remote-handle boundary is adapted.
Uint8Array.fromBase64 ??= value => new Uint8Array(Buffer.from(value, 'base64'));
globalThis.HTMLInputElement = InputElement;
globalThis.DataTransfer = DataTransferValue;
const element = new InputElement();
const unwrap = x => x instanceof Remote ? x.value : x;
class Remote { constructor(value) { this.value = value; this.closed = false; remoteLive++; } async evaluate(fn, ...args) { if (blockReceiver && this.value?.writer && fn.toString().includes("writer.write")) return await never(); return await fn(this.value, ...args.map(unwrap)); } async dispose() { if (!this.closed) { this.closed = true; remoteLive--; } } [Symbol.dispose]() { void this.dispose(); } [Symbol.asyncDispose]() { return this.dispose(); } }
function elementHandle() { const h = new Remote(element); h.evaluate = async (fn, ...args) => { if (blockBrowser) return await never(); return await fn(element, ...args.map(unwrap)); }; h.evaluateHandle = async (fn, ...args) => new Remote(await fn(element, ...args.map(unwrap))); h.uploadFile = async (...files) => { ordinary.push(files); }; h.asLocator = () => ({ click: async () => {} }); return h; }
const runner = new TaskRunner();
const queue = runner.createQueue();
const page = { id: 1, init: async () => {}, throwIfDialogOpen() {}, getElementByUid: async () => elementHandle(), pptrPage: { waitForFileChooser: async () => { throw Error('unexpected chooser'); } }, isClosed: () => false, getDialog: () => undefined };
const context = { taskQueue: queue, pageTaskQueue: () => queue, ensureBrowser: async () => ({ process: () => null, wsEndpoint: () => 'wss://browser.invalid' }), consumeReconnectNotice: () => false, getSelectedMcpPage: () => page, getPageById: () => page, validatePath: async p => { const resolved = path.resolve(p); if (!resolved.startsWith(work + path.sep)) throw Error('outside test authority'); validations.push(resolved); return resolved; }, getDevToolsData: async () => undefined, getSelectedMcpPageUrl: () => 'about:blank' };
const definition = uploadFile({ pageIdRouting: true });
const config = { resolved: { categoryInput: true, pageIdRouting: true } };
const owner = new ToolHandler(definition, config, async () => context, () => { throw Error('unexpected browser abandonment'); });
const args = p => ({ uid: 'file', pageId: 1, localFilePaths: [p], mimeTypes: ['text/plain'], transferTimeoutMs: 80 });
const text = result => result.content.map(x => x.text || '').join('\n');
const assertClosed = () => { assert.ok(handles.every(h => h.fd === -1), 'all acquired real descriptors closed'); assert.equal(remoteLive, 0, 'all returned remote handles disposed'); };
const bounded = (promise, ms = 1500) => Promise.race([promise, new Promise((_, reject) => { const t=setTimeout(() => reject(Error('external proof deadline')),ms); t.unref(); })]);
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
  delayOpen=true;result=await bounded(owner.handle(args(regular)));delayOpen=false;assert.equal(result.isError,true);assert.match(text(result),/timed out/);await new Promise(r=>setTimeout(r,180));assertClosed();const lateGuard=await bounded(queue.scheduleTask());lateGuard[Symbol.dispose]();released++;outcomes.push({name:'late-real-descriptor',closed:true,queueReleased:true});
  blockReceiver=true;result=await bounded(owner.handle(args(regular)));blockReceiver=false;assert.equal(result.isError,true);assert.match(text(result),/timed out/);await new Promise(r=>setTimeout(r,30));assertClosed();const readGuard=await bounded(queue.scheduleTask());readGuard[Symbol.dispose]();released++;outcomes.push({name:'read-transfer-deadline',closed:true,queueReleased:true});
  assert.ok(validations.includes(fifo)&&validations.includes(regular)&&validations.includes(symlink));
  console.log(JSON.stringify({mode,genuineFifo:true,writer:false,realToolHandler:true,realTaskRunner:true,openedDescriptors:handles.length,closedDescriptors:handles.filter(h=>h.fd===-1).length,queueReleases:released,outcomes}));
} finally { fs.open=nativeOpen; await fs.rm(work,{recursive:true,force:true}); }
