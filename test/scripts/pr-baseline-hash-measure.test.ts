import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { createBaselineFixture } from "./pr-baseline-native.test-support.js";

// Fixture executables use CommonJS, so their new output directory must be outside this ESM package.
const output = process.env.OPENCLAW_PR_HASH_MEASURE;
let fixtureEnvironment: NodeJS.ProcessEnv | undefined;
beforeAll(() => {
  if (!output || process.platform === "win32") {
    return;
  }
  const root = resolve(output!);
  mkdirSync(root);
  const files = Number(process.env.OPENCLAW_PR_HASH_FILES ?? 32);
  const logBytes = Number(process.env.OPENCLAW_PR_HASH_LOG_BYTES ?? 256 * 1024);
  const bytes = Buffer.alloc(18000, 0xa5);
  const mergePath = (index: number) => `payload/merge-${index}.txt`;
  const mergeText = (index: number, first = "base", last = "base") =>
    `${first} ${index}\n${"middle\n".repeat(128)}${last} ${index}\n`;
  const f = createBaselineFixture(root, 2, "IMPORTANT", (repo) => {
    for (let i = 0; i < files; i++) {
      const directory = join(repo, "payload", String(Math.floor(i / 100)));
      if (i % 100 === 0) {
        mkdirSync(directory, { recursive: true });
      }
      bytes.writeUInt32LE(i);
      writeFileSync(join(directory, `${i}.bin`), bytes);
      writeFileSync(join(repo, mergePath(i)), mergeText(i));
    }
  });
  const privateMarker = "benchmark-environment-must-stay-private";
  fixtureEnvironment = {
    ...process.env,
    ...f.env,
    PATH: process.env.PATH,
    OPENCLAW_PR_HASH_PRIVATE_SENTINEL: privateMarker,
  };
  for (let i = 0; i < files; i++) {
    writeFileSync(join(f.worktree, mergePath(i)), mergeText(i, "source"));
    writeFileSync(join(f.repo, mergePath(i)), mergeText(i, "base", "main"));
  }
  f.prepGit("commit", "-qam", "fix: benchmark source edits");
  f.approve();
  f.writeLocal("gates-build.log", Buffer.alloc(logBytes, 0x61));
  f.pass("prepare-baseline-refresh", f.manifest(f.advanceMain("synthetic baseline")));
  f.approve();
  f.publish();
  const main = f.advanceMain("successor baseline", [f.product[0]!]);
  f.pass("prepare-baseline-successor", f.successor(main));
  f.approve();
  const context = f.readLocal("prep-context.env").toString();
  const value = (name: string) => new RegExp(`^${name}=(.*)$`, "mu").exec(context)![1]!;
  const args = [
    "validate",
    "42",
    f.incoming,
    f.prepGit("rev-parse", "HEAD"),
    value("PREP_INCOMING_JSON_OID"),
    value("PREP_BASELINE_REFRESH_HEAD"),
    value("PREP_BASELINE_REFRESH_OID"),
  ];
  for (const arm of ["base", "candidate"]) {
    const source = join(root, arm);
    mkdirSync(source);
    for (const directory of ["pr-lib", "lib"]) {
      cpSync(join(process.cwd(), "scripts", directory), join(source, directory), {
        recursive: true,
      });
    }
    if (arm === "base") {
      writeFileSync(
        join(source, "pr-lib/baseline-refresh.mjs"),
        execFileSync("git", [
          "show",
          `${process.env.OPENCLAW_PR_HASH_BASE ?? "HEAD"}:scripts/pr-lib/baseline-refresh.mjs`,
        ]),
      );
    }
  }
  writeFileSync(
    join(root, "workload.json"),
    JSON.stringify({
      cwd: f.worktree,
      args,
      files,
      payloadBytes: files * bytes.length,
      logBytes,
    }),
  );
  fixtureEnvironment.OPENCLAW_PR_CAPTURED_MAIN = main;
  const workloadBytes = readFileSync(join(root, "workload.json"), "utf8");
  expect(Object.hasOwn(JSON.parse(workloadBytes), "env")).toBe(false);
  expect(workloadBytes.includes(privateMarker)).toBe(false);
  writeFileSync(
    join(root, "probe.mjs"),
    `
import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
if (process.env.OPENCLAW_PR_HASH_PRIVATE_SENTINEL !== ${JSON.stringify(privateMarker)}) {
 throw new Error('Benchmark child environment was not preserved.');
}
const start = performance.now(), cpu = process.cpuUsage();
const readIo = () => process.platform === 'linux' ? Object.fromEntries(
 fs.readFileSync('/proc/self/io','utf8').trim().split('\\n').map(l => {
  const [key,value] = l.split(':'); return [key,Number(value)];
 })) : null;
const before = readIo(), hashes = [], objectCalls = [];
let temporaryBytes = 0, temporaryFiles = 0, peakHeap = 0, peakExternal = 0, capturedReadBytes = 0;
const write = fs.writeFileSync, read = fs.readFileSync, run = cp.execFileSync, runAsync = cp.execFile;
fs.readFileSync = function(path,...rest) {
 const result = read.call(this,path,...rest);
 if (typeof path === 'number' && Buffer.isBuffer(result)) capturedReadBytes += result.length;
 return result;
};
fs.writeFileSync = function(path, bytes, ...rest) {
 if (String(path).includes('openclaw-pr-hash-')) {
  temporaryFiles++; temporaryBytes += Buffer.byteLength(bytes);
 }
 return write.call(this,path,bytes,...rest);
};
function recordHash(args,size,result) {
  hashes.push({bytes:size,write:args.includes('-w'),oid:String(result).trim()});
  const memory = process.memoryUsage();
  peakHeap = Math.max(peakHeap,memory.heapUsed); peakExternal = Math.max(peakExternal,memory.external);
}
cp.execFileSync = function(file,args,options,...rest) {
 if(args[0] === 'cat-file') objectCalls.push(args.slice(1));
 const hashing = args[0] === 'hash-object' && args.includes('--stdin');
 const size = hashing ? (options.input?.length ?? fs.fstatSync(options.stdio[0]).size) : 0;
 const result = run.call(this,file,args,options,...rest);
 if (hashing) recordHash(args,size,result);
 return result;
};
cp.execFile = function(file,args,options,callback) {
 if(args[0] === 'cat-file') objectCalls.push(args.slice(1));
 const hashing = args[0] === 'hash-object' && args.includes('--stdin');
 if(!hashing) return runAsync.apply(this,arguments);
 let size=0;
 const child=runAsync.call(this,file,args,options,(error,result,stderr)=>{
  if(hashing && !error) recordHash(args,size,result);
  callback(error,result,stderr);
 });
 if(hashing && child.stdin) {
  const end=child.stdin.end;
  child.stdin.end=function(bytes,...rest) {
   size=Buffer.byteLength(bytes);
   return end.call(this,bytes,...rest);
  };
 }
 return child;
};
syncBuiltinESMExports();
process.on('exit', () => {
 const after = readIo();
 write(process.env.HASH_MEASURE_RESULT, JSON.stringify({milliseconds:performance.now()-start,
  cpu:process.cpuUsage(cpu),usage:process.resourceUsage(),peakHeap,peakExternal,
  io:before ? Object.fromEntries(Object.keys(before).map(k => [k,after[k]-before[k]])) : null,
  temporaryBytes,temporaryFiles,capturedReadBytes,hashes,objectCalls}));
});
`,
  );
  writeFileSync(
    join(root, "measure.py"),
    `#!/usr/bin/env python3
import json,os,pathlib,resource,select,signal,subprocess,sys,threading,time
root=pathlib.Path(__file__).resolve().parent
work=json.loads((root/'workload.json').read_text())
env=dict(os.environ)
# Native platform tools, never the fixture's host PATH.
env['PATH']=os.environ['PATH']

def tree_rss(pid):
 snapshot=subprocess.run(['ps','-axo','pid=,ppid=,rss='],capture_output=True,text=True,check=True,timeout=2)
 rows={}
 for line in snapshot.stdout.splitlines():
  child,parent,rss=map(int,line.split())
  rows[child]=(parent,rss)
 if pid not in rows: return {}
 selected={pid}
 while True:
  children={child for child,(parent,_) in rows.items() if parent in selected}
  if children<=selected: break
  selected|=children
 return {child:rows[child][1] for child in selected}

class TreeSampler:
 def __init__(self,pid):
  self.pid=pid; self.done=threading.Event()
  self.samples=0; self.descendant_samples=0; self.peak=0; self.processes=0
  self.error=None; self.seconds=0
  self.thread=threading.Thread(target=self.observe)
  self.thread.start()
 def observe(self):
  while not self.done.is_set():
   start=time.monotonic()
   try: rows=tree_rss(self.pid)
   except Exception as error:
    self.error=str(error); return
   self.seconds+=time.monotonic()-start
   if rows:
    self.samples+=1; self.descendant_samples+=len(rows)>1
    self.peak=max(self.peak,sum(rows.values())); self.processes=max(self.processes,len(rows))
   self.done.wait(0.05)
 def finish(self):
  self.done.set(); self.thread.join(timeout=3)
  assert not self.thread.is_alive(), 'process-tree sampler did not drain'
  assert self.error is None, self.error
  assert self.samples and self.descendant_samples, 'process-tree RSS coverage unavailable'
  return {'peakKiB':self.peak,'peakProcesses':self.processes,'samples':self.samples,
   'descendantSamples':self.descendant_samples,'intervalMs':50,'samplingSeconds':self.seconds}

control=subprocess.Popen([sys.executable,'-c','''
import os,signal,sys
child=os.fork()
if child==0:
 data=bytearray(32*1024*1024)
 for index in range(0,len(data),4096): data[index]=1
 print(os.getpid(),flush=True)
 signal.pause()
else:
 def stop(signum,frame):
  os.waitpid(child,0)
  sys.exit(0)
 signal.signal(signal.SIGTERM,stop)
 signal.pause()
'''],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,start_new_session=True)
try:
 assert select.select([control.stdout],[],[],5)[0], 'held allocation did not become ready'
 held=int(control.stdout.readline())
 observed=tree_rss(control.pid)
 assert held in observed and observed[held]>=32*1024 and len(observed)>1
 print(json.dumps({'samplerControl':{'allocatedBytes':32*1024*1024,
  'observedTreeKiB':sum(observed.values()),'processes':len(observed)}}),flush=True)
finally:
 os.killpg(control.pid,signal.SIGTERM)
 control.communicate(timeout=5)

results=[]
for i,arm in enumerate(['base','base','base']+['base','candidate']*5):
 result=root/('sample-%d.json'%i)
 before=resource.getrusage(resource.RUSAGE_CHILDREN)
 start=time.monotonic(); load=os.getloadavg()
 run=subprocess.Popen(['node','--import',str(root/'probe.mjs'),str(root/arm/'pr-lib/correction-review.mjs'),*work['args']],
  cwd=work['cwd'],env={**env,'HASH_MEASURE_RESULT':str(result)},stdout=subprocess.PIPE,stderr=subprocess.PIPE,
  start_new_session=True)
 sampler=TreeSampler(run.pid)
 try:
  stdout,stderr=run.communicate(timeout=120)
 except subprocess.TimeoutExpired:
  os.killpg(run.pid,signal.SIGKILL); run.communicate(); raise
 finally:
  tree=sampler.finish()
 after=resource.getrusage(resource.RUSAGE_CHILDREN)
 sample=json.loads(result.read_text())
 sample.update(arm=arm,status=run.returncode,stdout=stdout.decode(),stderr=stderr.decode(),treeRSS=tree,
  childCpuIncludesSampler=True,
  loadBefore=load,loadAfter=os.getloadavg(),wallSeconds=time.monotonic()-start,treeUserSeconds=after.ru_utime-before.ru_utime,
  treeSystemSeconds=after.ru_stime-before.ru_stime)
 results.append(sample)
 print(json.dumps({**{k:v for k,v in sample.items() if k not in ['hashes','objectCalls','stdout','stderr']},
  'objectCalls':len(sample['objectCalls']),
  'hashCalls':len(sample['hashes']),'hashBytes':sum(h['bytes'] for h in sample['hashes'])}),flush=True)
 assert run.returncode == 0, stderr
 baseline=results[0]
 key=lambda h:(h['bytes'],h['write'],h['oid'])
 assert set(map(key,sample['hashes'])) == set(map(key,baseline['hashes']))
 assert [h for h in sample['hashes'] if h['write']] == [h for h in baseline['hashes'] if h['write']]
 assert sample['capturedReadBytes'] == baseline['capturedReadBytes']
 if arm=='candidate':
  assert len(sample['hashes']) <= len(baseline['hashes'])
  assert len(sample['objectCalls']) < len(baseline['objectCalls'])
 assert sample['stdout'] == results[0]['stdout']
 assert sample['temporaryBytes'] == (0 if arm=='candidate' else results[0]['temporaryBytes'])
(root/'results.json').write_text(json.dumps(results,indent=2))
assert all(s['temporaryBytes'] == 0 for s in results)
import statistics
summary={}
for arm in ['base','candidate']:
 samples=[s for s in results[3:] if s['arm']==arm]
 summary[arm]={'samples':len(samples),'objectCalls':sorted(set(len(s['objectCalls']) for s in samples))}
 for metric in ['wallSeconds','peakHeap','peakExternal']:
  values=sorted(s[metric] for s in samples)
  summary[arm][metric]={'median':statistics.median(values),'p95':values[-1],'min':values[0]}
 values=sorted(s['usage']['maxRSS'] for s in samples)
 summary[arm]['maxRSS']={'median':statistics.median(values),'p95':values[-1],'min':values[0]}
 values=sorted(s['treeRSS']['peakKiB'] for s in samples)
 summary[arm]['sampledTreeRSSKiB']={'median':statistics.median(values),'p95':values[-1],'min':values[0]}
print(json.dumps({'summary':summary}),flush=True)
`,
  );
});

it.skipIf(!output || process.platform === "win32")(
  "validates retained evidence with bounded Git object work",
  () => {
    const root = resolve(output!);
    const result = spawnSync("python3", [join(root, "measure.py")], {
      encoding: "utf8",
      env: fixtureEnvironment,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    console.log(result.stdout);
  },
);
