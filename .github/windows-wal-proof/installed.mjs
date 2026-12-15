import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'arm64');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const [archive, metaPath] = process.argv.slice(2).map((p) => path.resolve(p));
const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
assert.equal(meta.sha, '896c4102fbf9777d344500b709016b2b24491b1a');
assert.equal(createHash('sha256').update(fs.readFileSync(archive)).digest('hex'), meta.archive);
const root = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'oc-205701-'));
const prefix = path.join(root, 'npm');
const profile = 'wal205701-' + randomUUID().slice(0, 8);
const task = 'OpenClaw Gateway (profile: ' + profile + ')';
const state = path.join(os.userInfo().homedir, '.openclaw-'+profile);
const config = path.join(state, 'openclaw.json');
const npm = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const cli = path.join(prefix, 'node_modules', 'openclaw', 'openclaw.mjs');
const baseline = '2026.12.10';
const baselineIntegrity = 'sha512-oERunOShJYs4NPndCVGsui/QwZAKuDCgTC8UprOh4tC6Ifk9ZutMIqHVVHlEb8zyBKUyI+MZiyZdmE0V4WEliQ==';
function note(phase, data = {}) { console.log(JSON.stringify({ phase, ...data })); }
for (const dir of [prefix, state, ...['tmp', 'cache', 'appdata', 'localappdata'].map((s) => path.join(root,s))]) fs.mkdirSync(dir);
const env = { ...process.env };
for (const name of Object.keys(env)) if (/^(OPENCLAW_|NODE_OPTIONS$|NPM_CONFIG_|GITHUB_TOKEN$|GH_TOKEN$)/i.test(name)) delete env[name];
Object.assign(env, { HOME:os.userInfo().homedir, USERPROFILE:os.userInfo().homedir, OPENCLAW_PROFILE: profile, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: config, OPENCLAW_WINDOWS_TASK_NAME: task, OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER: '1', APPDATA: path.join(root,'appdata'), LOCALAPPDATA: path.join(root,'localappdata'), TEMP: path.join(root,'tmp'), TMP: path.join(root,'tmp'), TMPDIR: path.join(root,'tmp'), npm_config_prefix: prefix, npm_config_cache: path.join(root,'cache'), npm_config_registry: 'https://registry.npmjs.org', npm_config_userconfig: path.join(root,'user-npmrc'), npm_config_globalconfig: path.join(root,'global-npmrc'), PATH: [path.dirname(process.execPath), prefix, process.env.PATH].join(path.delimiter), NO_COLOR: '1' });
const schtasks = path.join(process.env.SystemRoot, 'System32', 'schtasks.exe');
const query = () => spawnSync(schtasks, ['/Query', '/TN', task, '/XML'], { env, stdio: ['ignore','pipe','pipe'], encoding:'utf8' });
const exists = () => query().status === 0;
assert.equal(exists(), false, 'unique task unexpectedly exists');
const portServer = net.createServer().listen({ host:'127.0.0.1', port:0 });
await once(portServer, 'listening');
const port = portServer.address().port;
await new Promise((resolve) => portServer.close(resolve));
env.OPENCLAW_GATEWAY_PORT = String(port);
const token = randomUUID();
const clean = (s) => s.replaceAll(token,'[fixture-token]').replaceAll(os.userInfo().homedir,'[runner-home]');
const options = { cwd: root, env, encoding:'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide:true };
function run(command, args, timeout = 240000) {
  const result = spawnSync(command, args, { ...options, timeout });
  if (result.status !== 0) throw new Error(args.slice(0,6).join(' ') + ' status=' + result.status + ' stdout=' + clean(String(result.stdout??'').slice(-1900)) + ' stderr=' + clean(String(result.error??result.stderr??'').slice(-1200)));
  return result.stdout;
}
const invoke = (args, timeout) => run(process.execPath, [cli, '--profile', profile, ...args], timeout);
const where = path.join(state, 'state', 'openclaw.sqlite');
const fixture = path.join(path.dirname(archive), 'fixture.mjs');
let child;
let cleanupError;
try {
  const pkg = JSON.parse(run(process.execPath, [npm,'pack','openclaw@'+baseline,'--json','--registry=https://registry.npmjs.org']))[0];
  const measured = 'sha512-' + createHash('sha512').update(fs.readFileSync(path.join(root,pkg.filename))).digest('base64');
  assert.equal(measured,baselineIntegrity);
  run(process.execPath,[npm,'install','--global','--prefix',prefix,path.join(root,pkg.filename)],480000);
  assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(cli),'package.json'),'utf8')).version,baseline);
  fs.writeFileSync(config,JSON.stringify({gateway:{mode:'local', bind:'loopback', port, auth:{mode:'token',token}}}));
  invoke(['gateway','install','--port',String(port),'--runtime','node','--json']);
  assert(exists(), 'the real scheduled task was not registered');
  async function readiness(label) {
    for(let n=0;n<90;n++){
      try { if ((await fetch('http://127.0.0.1:'+port+'/readyz',{signal:AbortSignal.timeout(1200)})).ok) {note(label,{status:'ready',scheduledTask:exists()});return;} } catch {}
      await delay(1000);
    }
    throw new Error(label + ': real scheduled task never answered readyz');
  }
  await readiness('baseline');
  invoke(['gateway','stop','--json']);
  assert(fs.existsSync(where),'baseline did not initialize its actual shared SQLite ledger');
  {
    using db = new DatabaseSync(where);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE proof(marker TEXT PRIMARY KEY); CREATE TABLE payload(id INTEGER PRIMARY KEY, body BLOB); BEGIN IMMEDIATE;');
    const fill = db.prepare('INSERT INTO payload(body) VALUES (zeroblob(?))');
    for (let index=0; index<132; index++) fill.run(8*1024*1024);
    db.exec('COMMIT');
    assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,0);
  }
  child = spawn(process.execPath,[fixture,'hold',where],{...options,stdio:['pipe','pipe','ignore']});
  const childExit = once(child,'exit');
  const lines = createInterface({input:child.stdout});
  const result = await Promise.race([lines[Symbol.asyncIterator]().next(),delay(30000,null,{ref:false})]);
  assert(result && !result.done);
  const observed = JSON.parse(result.value);
  assert(observed.mainBytes > 0x40000000 && observed.walBytes > 32);
  child.kill();
  await childExit;
  const mainBytes=fs.statSync(where).size, walBytes=fs.statSync(where+'-wal').size;
  assert(mainBytes > 0x40000000 && walBytes > 32);
  note('retained-source-at-updater-entry',{mainBytes,walBytes,foreignHolderExited:true});
  const receipt=path.join(root,'native-observer.jsonl');
  env.WAL205701_DATABASE=where;
  env.WAL205701_RECEIPT=receipt;
  env.NODE_OPTIONS='--import "'+pathToFileURL(path.join(path.dirname(archive),'observe.mjs')).href+'"';
  let resultText;
  try {resultText=invoke(['update','--yes','--tag','file:'+archive,'--json'],700000);}
  finally {delete env.NODE_OPTIONS;delete env.WAL205701_DATABASE;delete env.WAL205701_RECEIPT;}
  const events=fs.existsSync(receipt)?fs.readFileSync(receipt,'utf8').trim().split('\n').map((line)=>JSON.parse(line)):[];
  note('installed-observer',{events});
  const resultJson=JSON.parse(resultText);
  note('installed-updater-exit',{status:resultJson.status??resultJson.result?.status??null,from:baseline,to:meta.version});
  assert.equal(resultJson.status??resultJson.result?.status,'ok');
  await readiness('candidate');
  assert(exists());
  const identity=JSON.parse(fs.readFileSync(path.join(path.dirname(cli),'dist','build-info.json'),'utf8'));
  assert.equal(identity.commit,meta.sha,'installed candidate package identity');
  const after=JSON.parse(fs.readFileSync(config,'utf8'));
  assert.equal(after.gateway.port,port);assert.equal(after.gateway.bind,'loopback');assert.equal(after.gateway.auth.token,token);
  run(process.execPath,[fixture,'inspect',where]);
  note('installed-continuity',{build:identity.commit,settings:true,data:true,ready:true});
  const hit=events.find((event)=>event.phase==='observed-retained-wal-read-after-lock-range' && event.mainBytes>0x40000000 && event.walBytes>32 && events.some((e)=>e.phase==='exclusive' && e.pid===event.pid && e.threadId===event.threadId));
  note('installed-boundary',{qualified:Boolean(hit),reason:hit?null:'Updater continuity passed but the installed Doctor lock/read tuple was not observed'});
  if(!hit) process.exitCode=2;
} catch (error) {
  note('installed-error',{detail:clean(String(error.message)).slice(0,1400)});
  process.exitCode=1;
} finally {
  try {
    if(child && child.exitCode===null && child.signalCode===null){const exit=once(child,'exit');child.kill();await exit;}
    if(exists()) {
      const xml=query().stdout;
      assert(xml.includes(profile) || xml.toLowerCase().includes(root.toLowerCase()),'refusing to touch task without fixture identity');
      try { invoke(['gateway','stop','--json'],45000); } catch {}
      if(exists()) spawnSync(schtasks,['/End','/TN',task],{...options,timeout:30000});
      if(exists()) run(schtasks,['/Delete','/TN',task,'/F'],30000);
    }
    assert.equal(exists(),false);
    note('cleanup',{taskAbsent:true,ephemeralRunner:true});
  } catch(error) { cleanupError=error; note('cleanup-error',{detail:clean(String(error.message)).slice(0,300)}); process.exitCode=1; }
  if(!cleanupError) {fs.rmSync(state,{recursive:true,force:true,maxRetries:5,retryDelay:200});fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});}
}
