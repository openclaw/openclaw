import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { hasUnjoinedWork, runManagedCommand } from "../../scripts/lib/managed-child-process.mts";
import { resolveNodeCompilerArgs } from "../../scripts/lib/vitest-node-args.mts";
import { scriptModuleEntrypoints } from "../../scripts/script-module-runtime.test-support.mjs";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../src/infra/runtime-worker-url.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import {
  createFixtureDiagnostics,
  type FixtureDiagnostics,
} from "../helpers/fixture-diagnostics.js";
import { fixtureReceiptClientSource, useFixtureReceipts } from "../helpers/fixture-receipts.js";
import { createDeferred, withinTest } from "../helpers/promise.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { preparedScriptWrapperEnv } from "./prepared-script-wrapper.test-support.js";
import { toolingMtsEntrypoints } from "./tooling-mts-runtime.test-support.mts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const capsuleUrl = resolveRuntimeWorkerUrl(toolingMtsEntrypoints.crabboxSourceCapsule);
const wrapperSource = new URL("../../scripts/crabbox-wrapper.mts", import.meta.url);
const wrapperUrl = resolveRuntimeWorkerUrl(scriptModuleEntrypoints.crabboxWrapper);
const stagingImports = `const {createStaging,createMirrorStaging,trimMirrorStaging,runStagingCommand} = await import(${JSON.stringify(resolveRuntimeWorkerUrl(toolingMtsEntrypoints.crabboxStaging).href)});
const {captureClaimNamespace} = await import(${JSON.stringify(resolveRuntimeWorkerUrl(toolingMtsEntrypoints.crabboxStagingClaims).href)});
const {preserveCrabboxArtifacts} = await import(${JSON.stringify(resolveRuntimeWorkerUrl(toolingMtsEntrypoints.crabboxStagingArtifacts).href)});`;
const getReceipts = useFixtureReceipts(beforeAll, afterAll, "if-opened");

const artifactBytes = Buffer.from([0, 255, 128, 10, 65]);
type Receipt = {
  version: number;
  id: string;
  ownerPid: number;
  state: string;
  users: string;
  kind: string;
  durable: boolean;
  hold?: string;
};
type Stage = { root: string; source: string; receipt: Receipt; destination?: string };
type Recovery = { id: string; recovered: boolean; reason: string };
type Inspection = {
  entries: { id: string; status: string; reason: string }[];
  incomplete: boolean;
  nextCursor?: string;
  elapsedMs: number;
};

async function inspectEntries(
  run: (args: string[]) => Promise<{ status: number; stdout: string; stderr: string }>,
  signal: AbortSignal,
) {
  const entries: Inspection["entries"] = [];
  let after: string | undefined;
  for (let page = 0; page < 128; page++) {
    signal.throwIfAborted();
    const result = await run(["inspect", ...(after ? ["--after", after] : [])]);
    expect(result.status, result.stderr).toBe(0);
    const inspection = JSON.parse(result.stdout) as Inspection;
    entries.push(...inspection.entries);
    if (!inspection.incomplete) {
      return entries;
    }
    after = inspection.nextCursor;
  }
  throw new Error("Staging inspection is still incomplete after 128 pages.");
}

type SourceKind = "empty" | "committed";

async function withFixture(
  sourceKind: SourceKind,
  scenario: (context: ReturnType<typeof createFixture>) => Promise<void>,
) {
  const completion = (async () => {
    const diagnostics = createFixtureDiagnostics("staging-recovery");
    const f = createFixture(sourceKind, diagnostics);
    let failure: Error | undefined;
    try {
      await scenario(f);
    } catch (error) {
      failure =
        error instanceof Error ? error : new Error("Recovery scenario failed", { cause: error });
    }
    try {
      await f.close(Boolean(failure));
    } catch (error) {
      diagnostics?.report("failure");
      throw failure
        ? new AggregateError([failure, error], "Recovery assertion and fixture cleanup failed", {
            cause: error,
          })
        : error;
    }
    if (failure) {
      throw failure;
    }
  })();
  onTestFinished(async () => {
    await completion.catch(() => {});
  });
  await completion;
}

function createFixture(sourceKind: SourceKind, diagnostics?: FixtureDiagnostics) {
  const nodeExecutable = resolveTestNodeExecPath();
  const nodeArgs = resolveNodeCompilerArgs();
  // openclaw-temp-dir: allow retain input ownership when a child cannot be joined
  const root = mkdtempSync(join(tmpdir(), "openclaw-crabbox-recovery-"));
  const source = join(root, "source"),
    staging = join(root, "staging"),
    bin = join(root, "bin"),
    home = join(root, "home");
  const cli = join(bin, "crabbox"),
    plan = join(root, "inventory.json"),
    calls = join(root, "native-calls.jsonl"),
    nodePolicy = join(root, "node-policy.jsonl"),
    state = join(root, "state");
  for (const path of [source, staging, bin, home, join(state, "crabbox", "claims")]) {
    mkdirSync(path, { recursive: true });
  }
  const env: NodeJS.ProcessEnv = {
    ...createNestedGitEnv(),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: state,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_COUNT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    PATH: bin + delimiter + process.env.PATH,
    OPENCLAW_CRABBOX_WRAPPER_IGNORE_REPO_BINARY: "1",
    OPENCLAW_CRABBOX_SYNC_TMPDIR: staging,
  };
  delete env.GIT_CONFIG_PARAMETERS;
  const gitAt = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", ["-C", cwd, ...args], {
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  const initialize = (directory: string) => {
    gitAt(directory, "init", "--quiet", "--initial-branch=main", "--template=");
    gitAt(directory, "remote", "add", "origin", "https://example.invalid/fixture.git");
  };
  initialize(source);
  const commit = (cwd = source) => {
    gitAt(cwd, "add", "-A");
    gitAt(cwd, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
  };
  if (sourceKind === "committed") {
    writeFileSync(join(source, "source.txt"), "retained source\n");
    commit();
  }
  const inventory = (
    claims: { leaseId: string; repoRoot: string }[] = [],
    gate?: { ready: string; release: string },
  ) => writeFileSync(plan, JSON.stringify({ claims, gate }));
  inventory();
  writeFileSync(calls, "");
  writeFileSync(
    cli,
    `#!/usr/bin/env -S ${JSON.stringify(nodeExecutable)} ${nodeArgs.join(" ")}
import fs from 'node:fs';
${fixtureReceiptClientSource(getReceipts().endpoint)}
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(nodePolicy)}, JSON.stringify({entry:'claims-cli', nodeArgs:process.execArgv.filter(flag=>${JSON.stringify(nodeArgs)}.includes(flag))}) + '\\n');
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (JSON.stringify(args) !== JSON.stringify(['claims','list','--json'])) process.exit(91);
const plan = JSON.parse(fs.readFileSync(${JSON.stringify(plan)}, 'utf8'));
const finish = () => process.stdout.write(JSON.stringify({version:1,source:'local-claims',claims:plan.claims,problems:[]}));
if (plan.gate) {
  fs.writeFileSync(plan.gate.ready, 'ready');
  sendReceipt(plan.gate.ready, 'ready');
  const timer = setInterval(() => { if (fs.existsSync(plan.gate.release)) { clearInterval(timer); finish(); } }, 10);
} else finish();
`,
  );
  chmodSync(cli, 0o700);
  const controllers = new Set<AbortController>(),
    pending = new Set<Promise<unknown>>();
  let unjoined = false;
  const phases = new Map<string, ReturnType<typeof createDeferred<void>>>();
  const phase = (path: string) => {
    let gate = phases.get(path);
    if (!gate) {
      gate = createDeferred();
      phases.set(path, gate);
    }
    return gate.promise;
  };
  const command = (
    binary: string,
    args: string[],
    override: NodeJS.ProcessEnv = {},
    timeoutMs = 30_000,
    role = "command",
  ) => {
    const observation = diagnostics?.command(role);
    const controller = new AbortController();
    controllers.add(controller);
    const task = (async () => {
      let stdout = "",
        stderr = "",
        signal: NodeJS.Signals | null = null,
        tooLarge = false;
      let failure: unknown;
      try {
        const status = await runManagedCommand({
          bin: binary,
          args,
          cwd: repository,
          env: { ...env, ...override },
          stdio: ["ignore", "pipe", "pipe", "pipe"],
          timeoutMs,
          requireProcessTreeExit: true,
          signal: controller.signal,
          onReady(child) {
            let phasesBuffer = "";
            child.stdio[3]?.on("data", (chunk: Buffer) => {
              phasesBuffer += chunk.toString();
              let newline: number;
              while ((newline = phasesBuffer.indexOf("\n")) >= 0) {
                const path = phasesBuffer.slice(0, newline);
                phasesBuffer = phasesBuffer.slice(newline + 1);
                void phase(path);
                phases.get(path)!.resolve();
              }
            });
            const capture = (chunk: Buffer, output: "stdout" | "stderr") => {
              observation?.output(output, chunk.byteLength);
              if (tooLarge) {
                return;
              }
              if (stdout.length + stderr.length + chunk.length > 1024 * 1024) {
                tooLarge = true;
                controller.abort(new Error("Recovery fixture output exceeded its limit"));
              } else if (output === "stdout") {
                stdout += chunk.toString();
              } else {
                stderr += chunk.toString();
              }
            };
            child.stdout!.on("data", (chunk: Buffer) => capture(chunk, "stdout"));
            child.stderr!.on("data", (chunk: Buffer) => capture(chunk, "stderr"));
            child.once("exit", (_code, received) => {
              signal = received;
            });
            observation?.ready(child);
          },
        });
        expect(tooLarge).toBe(false);
        return { status, signal, stdout, stderr };
      } catch (error) {
        failure = error;
        unjoined ||= hasUnjoinedWork(error);
        throw error;
      } finally {
        observation?.settled(failure);
        controllers.delete(controller);
      }
    })();
    pending.add(task);
    void task.then(
      () => pending.delete(task),
      () => pending.delete(task),
    );
    return task;
  };
  const program = (
    body: string,
    prelude = "",
    timeoutMs = 30_000,
    role = "program",
    includeCapsule = false,
  ) =>
    command(
      nodeExecutable,
      [
        ...nodeArgs,
        ...resolveRuntimeWorkerArgv(capsuleUrl, nodeExecutable).slice(0, -1),
        "--input-type=module",
        "-e",
        `import fs from 'node:fs';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import {join,resolve,basename} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
const ctx = ${JSON.stringify({ root, repository: source, staging, cli, calls })};
function notifyFixturePhase(path) {
  fs.writeFileSync(path, 'ready');
  // A synchronous pipe write reaches the parent even while SQLite blocks this thread.
  fs.writeSync(3, path + '\\n');
}
${prelude}
syncBuiltinESMExports();
${includeCapsule ? `const {prepareCrabboxSourceCapsule} = await import(${JSON.stringify(capsuleUrl.href)});` : ""}
${stagingImports}
${body}`,
      ],
      {},
      timeoutMs,
      role,
    );
  const prepare = async (
    after = "",
    options: {
      paths?: string[];
      before?: string;
      prelude?: string;
      localGitSeed?: boolean;
      reuseMirror?: boolean;
    } = {},
  ) => {
    const names = options.paths ?? ["source.txt"];
    const selection = `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(nodePolicy)},JSON.stringify({entry:'source-selection',nodeArgs:process.execArgv.filter(flag=>${JSON.stringify(nodeArgs)}.includes(flag))})+'\\n');const paths=${JSON.stringify(names)}.filter(path=>fs.lstatSync(path,{throwIfNoEntry:false}));process.stdout.write(JSON.stringify({candidate:{files:paths.length},topFiles:paths.map(path=>({path})),localGitSeed:${options.localGitSeed ? "{source:'local'}" : "undefined"}}));`;
    const result = await program(
      `
${options.before ?? ""}
const cap = prepareCrabboxSourceCapsule({repoRoot:ctx.repository,syncRoot:ctx.staging,base:'HEAD',reuseMirror:${Boolean(options.reuseMirror)},syncPlan:{command:process.execPath,args:${JSON.stringify([...nodeArgs, "-e", selection])}}});
let artifacts;
${after}
const receipt = JSON.parse(fs.readFileSync(join(cap.staging.root,'staging.json'),'utf8'));
fs.writeSync(1,JSON.stringify({nodeArgs:process.execArgv.slice(0,process.execArgv.indexOf('-e')),root:cap.staging.root,source:cap.directory,receipt,destination:artifacts?.kind==='copied'?artifacts.destination.path:undefined}));
process.kill(process.pid,'SIGKILL');`,
      options.prelude,
      options.before ? 120_000 : 30_000,
      "prepare",
      true,
    );
    expect(result.signal, result.stderr).toBe("SIGKILL");
    const { nodeArgs: producerNodeArgs, ...stage } = JSON.parse(result.stdout) as Stage & {
      nodeArgs: string[];
    };
    expect(producerNodeArgs, "fixture producer inherits the Node shutdown policy").toContain(
      "--no-concurrent-sparkplug",
    );
    return stage;
  };
  const wrapper = (args: string[], override: NodeJS.ProcessEnv = {}) =>
    command(
      nodeExecutable,
      [...nodeArgs, resolve(repository, "scripts/crabbox-wrapper.mjs"), "staging", ...args],
      preparedScriptWrapperEnv([[wrapperSource, wrapperUrl]], { ...env, ...override }),
      undefined,
      "wrapper",
    );
  const recover = async (stage: Stage, args: string[] = [], override: NodeJS.ProcessEnv = {}) => {
    const result = await wrapper(["recover", stage.receipt.id, ...args], override);
    const report = JSON.parse(result.stdout) as Recovery;
    expect(result.status, result.stdout + result.stderr).toBe(report.recovered ? 0 : 1);
    return { ...result, report };
  };
  const waitForPhase = (
    path: string,
    operation: Promise<unknown>,
    signal: AbortSignal,
    receipt = false,
  ) =>
    withinTest(
      Promise.race([
        receipt ? getReceipts().waitFor(path, "ready") : phase(path),
        operation.then(() => {
          expect(existsSync(path), "fixture never reached its synchronization point: " + path).toBe(
            true,
          );
        }),
      ]),
      signal,
    );
  return {
    root,
    source,
    staging,
    calls,
    nodePolicies: () =>
      readFileSync(nodePolicy, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { entry: string; nodeArgs: string[] }),
    command,
    program,
    prepare,
    wrapper,
    recover,
    inventory,
    createRepository(name: string) {
      const directory = join(root, name);
      mkdirSync(directory);
      initialize(directory);
      return directory;
    },
    commit,
    git: (...args: string[]) => gitAt(source, ...args),
    waitForPhase,
    stage: (value: string) => diagnostics?.stage(value),
    receipt: (stage: Stage) =>
      JSON.parse(readFileSync(join(stage.root, "staging.json"), "utf8")) as Receipt,
    async close(failed = false) {
      for (const controller of controllers) {
        controller.abort();
      }
      if (failed) {
        diagnostics?.report("failure");
      }
      await Promise.allSettled(pending);
      if (unjoined) {
        console.error("Recovery fixture retained after unverified child cleanup: " + root);
        throw Object.assign(new Error("Recovery fixture still has unjoined work"), {
          processTreeState: "indeterminate",
        });
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const admit = "cap.staging.admitted(captureClaimNamespace(cap.directory), ['cbx_fixture']);";
const diagnostics =
  "fs.mkdirSync(join(cap.directory,'.crabbox','runs','lease'),{recursive:true});fs.writeFileSync(join(cap.directory,'.crabbox','runs','lease','output.bin'),Buffer.from([0,255,128,10,65]));";
const preserve =
  "artifacts=preserveCrabboxArtifacts(cap.directory,ctx.repository);cap.staging.preserved(artifacts);";
function interruptedRemoval(remove: "none" | "file" | "payload") {
  return `const originalRm=fs.rmSync;let interrupted=false;
fs.rmSync=(path,options)=>{if(path===cap.staging.payload){interrupted=true;${remove === "file" ? "originalRm(join(cap.directory,'source.txt'));" : remove === "payload" ? "originalRm(path,options);" : ""}throw new Error('fixture interrupted removal');}return originalRm(path,options);};
syncBuiltinESMExports();try{cap.staging.dispose();}catch(error){if(!interrupted)throw error;}finally{fs.rmSync=originalRm;syncBuiltinESMExports();}
if(!interrupted)throw new Error('fixture failed to interrupt disposal');`;
}

const seedMirror = `
function seed(owner) {
  if (!owner) throw new Error('mirror allocation failed');
  const source=join(owner.staging.payload,'source');fs.mkdirSync(source);
  const bytes=Buffer.from('uncommitted mirror source\\n');fs.writeFileSync(join(source,'source.txt'),bytes);
  fs.writeFileSync(join(owner.staging.root,'mirror.sqlite'),'closed fixture cache');
  const blob=crypto.createHash('sha1').update('blob '+bytes.length+'\\0').update(bytes).digest('hex');
  owner.staging.prepared({files:[{path:'source.txt',mode:'100644',blob}],deleted:[]});
  return source;
}`;

function preloadEnv(path: string) {
  return {
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(path).href}`]
      .filter(Boolean)
      .join(" "),
  };
}

function stagedSlotKey(staging: string) {
  const mirrors = join(staging, "mirrors");
  return readdirSync(mirrors).find((name) => existsSync(join(mirrors, name, "stage")))!;
}

function disposalPath(staging: string, { root, receipt: { id } }: Stage) {
  return join(staging, basename(root).replace(id, "disposal-" + id));
}

function holdDatabase(path: string) {
  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
  let released = false;
  return () => {
    if (!released) {
      database.exec("ROLLBACK");
      database.close();
      released = true;
    }
  };
}

async function idleMirrors(
  f: ReturnType<typeof createFixture>,
  repositories: string[],
  fillCapacity = false,
) {
  const result = await f.program(`${seedMirror}
const stages=${JSON.stringify(repositories)}.map(repository=>{
  const owner=createMirrorStaging(ctx.staging,repository);const source=seed(owner);owner.finish();
  return {root:owner.staging.root,source,receipt:JSON.parse(fs.readFileSync(join(owner.staging.root,'staging.json'),'utf8'))};
});
if(${fillCapacity})for(let i=stages.length;i<32;i++)fs.mkdirSync(join(ctx.staging,'mirrors',String(i).padStart(64,'0')),{mode:0o700});
console.log(JSON.stringify(stages));`);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Stage[];
}

function blockingMirrorIo(root: string, hook: string) {
  return `const {DatabaseSync}=await import('node:sqlite');
function blockedIo(){
  const gate=new DatabaseSync(${JSON.stringify(join(root, "io-gate.sqlite"))},{timeout:15000});
  notifyFixturePhase(${JSON.stringify(join(root, "io-ready"))});
  try{gate.exec('BEGIN EXCLUSIVE');gate.exec('ROLLBACK');}finally{gate.close();}
}
${hook}`;
}

describe.skipIf(process.platform === "win32")("Crabbox reusable staging ownership", () => {
  it("does not request another inspection page after cancellation", async () => {
    const controller = new AbortController();
    const cancelled = new Error("inspection cancelled");
    let requests = 0;
    const inspect = async () => {
      requests++;
      controller.abort(cancelled);
      return {
        status: 0,
        stdout: JSON.stringify({ entries: [], incomplete: true }),
        stderr: "",
      };
    };
    await expect(inspectEntries(inspect, controller.signal)).rejects.toBe(cancelled);
    expect(requests).toBe(1);
  });

  it("flushes piped inspection JSON before exiting", async () =>
    withFixture("empty", async (f) => {
      const preload = join(f.root, "cork-stdout.mjs");
      writeFileSync(
        preload,
        "process.stdout.cork(); process.once('beforeExit', () => process.stdout.uncork());\n",
      );
      const result = await f.wrapper(["inspect"], preloadEnv(preload));
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ entries: [], incomplete: false });
    }));

  it("waits for allocation contention and reuses the other repository's warm mirror", async ({
    signal,
  }) =>
    withFixture("empty", async (f) => {
      const other = f.createRepository("other-repository");
      const [, warm] = await idleMirrors(f, [f.source, other]);
      const unlock = holdDatabase(join(f.staging, "mirrors", ".allocation.lock"));
      const ready = join(f.root, "allocation-waiting");
      try {
        const pending = f.program(
          `const next=createMirrorStaging(ctx.staging,${JSON.stringify(other)});
console.log(JSON.stringify({reused:next?.reused,root:next?.staging.root}));next?.discard();`,
          `const error=console.error;console.error=(...args)=>{error(...args);if(args.join(' ').includes('waiting for source mirror allocation'))notifyFixturePhase(${JSON.stringify(ready)});};`,
        );
        await f.waitForPhase(ready, pending, signal);
        unlock();
        const result = await pending;
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ reused: true, root: warm!.root });
        expect(result.stderr.match(/waiting for source mirror allocation/g)).toHaveLength(1);
        expect(result.stderr).not.toContain("using a fresh capsule");
      } finally {
        unlock();
      }
    }));

  it.each(["fresh capsule", "contending allocator"] as const)(
    "bounds the shared allocation wait for a %s",
    async (mode) =>
      withFixture(mode === "fresh capsule" ? "committed" : "empty", async (f) => {
        const [warm] = await idleMirrors(f, [f.source]);
        const capsule = mode === "fresh capsule";
        const unlock = capsule
          ? holdDatabase(join(f.staging, "mirrors", ".allocation.lock"))
          : () => {};
        try {
          const result = capsule
            ? await f.program(
                `const cap=prepareCrabboxSourceCapsule({repoRoot:ctx.repository,syncRoot:ctx.staging,base:'HEAD',reuseMirror:true,syncPlan:{command:process.execPath,args:['-e','process.stdout.write(JSON.stringify({candidate:{files:1},topFiles:[{path:"source.txt"}]}))']}});
const receipt=JSON.parse(fs.readFileSync(join(cap.staging.root,'staging.json'),'utf8'));
console.log(JSON.stringify({budgets,root:cap.staging.root,mirror:Boolean(receipt.mirror),source:fs.readFileSync(join(cap.directory,'source.txt'),'utf8')}));cap.cleanup();`,
                `const {DatabaseSync}=await import('node:sqlite');const execute=DatabaseSync.prototype.exec;const budgets=[];
DatabaseSync.prototype.exec=function(sql){const match=/busy_timeout\\s*=\\s*(\\d+)/u.exec(sql);if(match&&Number(match[1])>0){budgets.push(Number(match[1]));sql=sql.replace(match[0],'busy_timeout=1');}return execute.call(this,sql);};`,
                30_000,
                "capsule",
                true,
              )
            : await f.program(
                `try{const next=createMirrorStaging(ctx.staging,ctx.repository);console.log(JSON.stringify({allocated:Boolean(next),budgets,journalRetried}));next?.discard();}finally{execute.call(holder,'ROLLBACK');holder.close();}`,
                `const {DatabaseSync}=await import('node:sqlite');const execute=DatabaseSync.prototype.exec;
const holder=new DatabaseSync(join(ctx.staging,'mirrors','.allocation.lock'),{timeout:0});
execute.call(holder,'PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
const budgets=[];let journalRetried=false;
DatabaseSync.prototype.exec=function(sql){
  const match=/busy_timeout\\s*=\\s*(\\d+)/u.exec(sql);
  if(match){budgets.push(Number(match[1]));sql=sql.replace(match[0],'busy_timeout=1');}
  if(sql==='PRAGMA journal_mode=MEMORY'){
    execute.call(holder,'ROLLBACK');
    const result=execute.call(this,sql);journalRetried=true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
    execute.call(holder,'BEGIN EXCLUSIVE');
    return result;
  }
  return execute.call(this,sql);
};`,
              );
          expect(result.status, result.stderr).toBe(0);
          if (capsule) {
            expect(JSON.parse(result.stdout)).toMatchObject({
              budgets: [120_000],
              mirror: false,
              source: "retained source\n",
            });
            expect(JSON.parse(result.stdout).root).not.toBe(warm!.root);
          } else {
            const outcome = JSON.parse(result.stdout) as {
              allocated: boolean;
              budgets: number[];
              journalRetried: boolean;
            };
            expect(outcome).toMatchObject({ allocated: false, journalRetried: true });
            expect(outcome.budgets).toHaveLength(2);
            expect(outcome.budgets[0]).toBe(120_000);
            expect(outcome.budgets[1]).toBeGreaterThan(0);
            expect(outcome.budgets[1]).toBeLessThan(outcome.budgets[0]!);
          }
          expect(result.stderr.match(/waiting for source mirror allocation/g)).toHaveLength(1);
          expect(result.stderr).toContain(
            "[crabbox] source mirror allocation is busy; using a fresh capsule",
          );
          expect(existsSync(warm!.root)).toBe(true);
        } finally {
          unlock();
        }
      }),
  );

  it.for(["database digest", "eviction"] as const)(
    "keeps another warm slot available while a reserved slot's %s is slow",
    async (mode, { signal }) =>
      withFixture("empty", async (f) => {
        const eviction = mode === "eviction";
        const other = f.createRepository("other-repository");
        const newcomer = eviction ? f.createRepository("new-repository") : undefined;
        const [slow, warm] = await idleMirrors(f, [f.source, other], eviction);
        const unlock = holdDatabase(join(f.root, "io-gate.sqlite"));
        try {
          const pending = f.program(
            eviction
              ? `await trimMirrorStaging(ctx.staging,${JSON.stringify(newcomer)},{minimumFreeBytes:0,reserveSlot:true});const next=createMirrorStaging(ctx.staging,${JSON.stringify(newcomer)});console.log(JSON.stringify({allocated:Boolean(next),reused:next?.reused}));next?.discard();`
              : "const next=createMirrorStaging(ctx.staging,ctx.repository);console.log(JSON.stringify({reused:next?.reused,root:next?.staging.root}));next?.discard();",
            blockingMirrorIo(
              f.root,
              eviction
                ? `const remove=fs.rmSync;fs.rmSync=(path,...args)=>{if(path===${JSON.stringify(join(slow!.root, "payload"))})blockedIo();return remove(path,...args);};`
                : `const open=fs.openSync,read=fs.readSync;let databaseFd;
fs.openSync=(path,...args)=>{const fd=open(path,...args);if(path===${JSON.stringify(join(slow!.root, "mirror.sqlite"))})databaseFd=fd;return fd;};
fs.readSync=(fd,...args)=>{if(fd===databaseFd){databaseFd=undefined;blockedIo();}return read(fd,...args);};`,
            ),
          );
          await f.waitForPhase(join(f.root, "io-ready"), pending, signal);
          const concurrent = await f.program(
            eviction
              ? `const victim=createMirrorStaging(ctx.staging,ctx.repository);const next=createMirrorStaging(ctx.staging,${JSON.stringify(other)});
console.log(JSON.stringify({victimAdopted:Boolean(victim),reused:next?.reused,root:next?.staging.root}));victim?.discard();next?.discard();`
              : `const next=createMirrorStaging(ctx.staging,${JSON.stringify(other)});console.log(JSON.stringify({reused:next?.reused,root:next?.staging.root}));next?.discard();`,
          );
          expect(concurrent.status, concurrent.stderr).toBe(0);
          expect(JSON.parse(concurrent.stdout)).toEqual({
            ...(eviction ? { victimAdopted: false } : {}),
            reused: true,
            root: warm!.root,
          });
          expect(concurrent.stderr).not.toContain("waiting for source mirror allocation");
          if (eviction) {
            expect(existsSync(slow!.root)).toBe(true);
          }
          unlock();
          const result = await pending;
          expect(result.status, result.stderr).toBe(0);
          expect(JSON.parse(result.stdout)).toEqual(
            eviction ? { allocated: true, reused: false } : { reused: true, root: slow!.root },
          );
          if (eviction) {
            expect(existsSync(slow!.root)).toBe(false);
            expect(
              readdirSync(join(f.staging, "mirrors")).filter((name) => name !== ".allocation.lock"),
            ).toHaveLength(32);
          }
        } finally {
          unlock();
        }
      }),
  );

  it("records interrupted eviction for recovery and rejects changed disposal metadata", async () =>
    withFixture("empty", async (f) => {
      const newcomer = f.createRepository("new-repository");
      const [victim] = await idleMirrors(f, [f.source], true);
      const interrupted = await f.program(
        `await trimMirrorStaging(ctx.staging,${JSON.stringify(newcomer)},{minimumFreeBytes:0,reserveSlot:true});createMirrorStaging(ctx.staging,${JSON.stringify(newcomer)});throw new Error('eviction did not reach disposal');`,
        `const remove=fs.rmSync;fs.rmSync=(path,...args)=>{if(path===${JSON.stringify(join(victim!.root, "payload"))}){remove(${JSON.stringify(join(victim!.source, "source.txt"))});process.kill(process.pid,'SIGKILL');}return remove(path,...args);};`,
      );
      expect(interrupted.signal, interrupted.stderr).toBe("SIGKILL");
      expect(f.receipt(victim!)).toMatchObject({ mirror: { idle: true, disposing: true } });
      const unexpected = join(victim!.root, "unrecorded-disposal-data");
      writeFileSync(unexpected, "preserve unknown bytes");
      expect((await f.recover(victim!)).report.recovered).toBe(false);
      expect(readFileSync(unexpected, "utf8")).toBe("preserve unknown bytes");
      rmSync(unexpected);
      const recovered = await f.program(
        `process.exitCode=await runStagingCommand(['recover',${JSON.stringify(victim!.receipt.id)}],ctx.staging,{binary:ctx.cli,cwd:ctx.repository});if(receiptWrites!==0)throw new Error('resuming durable disposal rewrote its receipt');`,
        `const open=fs.openSync,close=fs.closeSync,flush=fs.fsyncSync;const receiptDescriptors=new Set();let receiptWrites=0;
fs.openSync=(path,...args)=>{const fd=open(path,...args);if(typeof path==='string'&&basename(path).startsWith('.staging.json.')){receiptWrites++;receiptDescriptors.add(fd);}return fd;};
fs.closeSync=(fd)=>{receiptDescriptors.delete(fd);return close(fd);};
fs.fsyncSync=(fd)=>{if(receiptDescriptors.has(fd))throw Object.assign(new Error('fixture receipt flush unavailable'),{code:'EINVAL'});return flush(fd);};`,
      );
      expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
      expect((JSON.parse(recovered.stdout) as Recovery).recovered).toBe(true);
      expect(existsSync(victim!.root)).toBe(false);
      expect(
        readdirSync(join(f.staging, "mirrors")).filter((name) => name !== ".allocation.lock"),
      ).toHaveLength(31);
    }));

  it.for(["receipt", "root", "stage", "lock", "slot"] as const)(
    "recovers disposal interrupted after removing the %s while protecting replacements",
    async (phase, { signal }) =>
      withFixture("empty", async (f) => {
        const replacement = join(f.root, "replacement-directory");
        mkdirSync(replacement, { mode: 0o700 });
        writeFileSync(join(replacement, "sentinel"), "preserve replacement bytes");
        const [victim] = await idleMirrors(f, [f.source]);
        const key = readdirSync(join(f.staging, "mirrors")).find(
          (name) => name !== ".allocation.lock",
        )!;
        const slot = join(f.staging, "mirrors", key);
        const tombstone = disposalPath(f.staging, victim!);
        const target = {
          receipt: join(victim!.root, "staging.json"),
          root: victim!.root,
          stage: join(slot, "stage"),
          lock: join(slot, "lock"),
          slot,
        }[phase];
        const args = ["recover", victim!.receipt.id];
        let expireInspection = phase === "slot";
        const invoke = async (command: string[]) => {
          const expire = command[0] === "inspect" && expireInspection;
          if (expire) {
            expireInspection = false;
          }
          const result = await f.program(
            `process.exitCode=await runStagingCommand(${JSON.stringify(command)},ctx.staging,{binary:ctx.cli,cwd:ctx.repository});`,
            expire
              ? `${orderedDirectories(["mirrors"], "first")}
const now=performance.now.bind(performance);let elapsed=0;
Object.defineProperty(performance,'now',{value:()=>now()+elapsed});
const open=fs.opendirSync;
fs.opendirSync=(path,...args)=>{const directory=open(path,...args);if(resolve(path)===resolve(ctx.staging)){const read=directory.readSync.bind(directory);directory.readSync=()=>{const entry=read();elapsed=1000;return entry;};}return directory;};`
              : "",
          );
          if (expire) {
            const page = JSON.parse(result.stdout) as Inspection;
            expect(page).toMatchObject({
              entries: [{ id: victim!.receipt.id, status: "candidate" }],
              incomplete: true,
              nextCursor: basename(tombstone),
            });
          }
          return result;
        };
        const interrupted = await f.program(
          `process.exitCode=await runStagingCommand(${JSON.stringify(args)},ctx.staging,{binary:ctx.cli,cwd:ctx.repository});`,
          `for(const method of ['rmSync','rmdirSync','unlinkSync']){const original=fs[method];fs[method]=(path,...args)=>{const result=original(path,...args);if(path===${JSON.stringify(target)})process.kill(process.pid,'SIGKILL');return result;};}`,
        );
        expect(interrupted.signal, interrupted.stderr).toBe("SIGKILL");
        expect(existsSync(tombstone)).toBe(true);
        expect(await inspectEntries(invoke, signal)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: victim!.receipt.id, status: "candidate" }),
          ]),
        );

        const replaced = phase === "receipt" || phase === "root" ? victim!.root : slot;
        const retained = join(f.root, "retained-directory");
        const hadOriginal = existsSync(replaced);
        if (hadOriginal) {
          renameSync(replaced, retained);
        }
        renameSync(replacement, replaced);
        const refused = await invoke(args);
        expect(refused.status, refused.stdout + refused.stderr).toBe(1);
        expect((JSON.parse(refused.stdout) as Recovery).recovered).toBe(false);
        expect(readFileSync(join(replaced, "sentinel"), "utf8")).toBe("preserve replacement bytes");
        expect(existsSync(tombstone)).toBe(true);
        rmSync(replaced, { recursive: true });
        if (hadOriginal) {
          renameSync(retained, replaced);
        }

        const successor = phase === "slot" ? (await idleMirrors(f, [f.source]))[0] : undefined;
        const recovered = await invoke(args);
        expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
        expect((JSON.parse(recovered.stdout) as Recovery).recovered).toBe(true);
        expect(existsSync(victim!.root)).toBe(false);
        expect(existsSync(slot)).toBe(Boolean(successor));
        expect(existsSync(tombstone)).toBe(false);
        if (successor) {
          expect(f.receipt(successor)).toEqual(successor.receipt);
          expect(readFileSync(join(successor.source, "source.txt"), "utf8")).toBe(
            "uncommitted mirror source\n",
          );
        }
      }),
  );

  it.for(["before-stage", "stage", "lock", "slot"] as const)(
    "recovers receipt-less disposal interrupted at %s without adopting replacements",
    async (phase, { signal }) =>
      withFixture("empty", async (f) => {
        const newcomer = f.createRepository("new-repository");
        const unexpectedRoot = join(f.root, "unexpected-root");
        const unexpectedSlot = join(f.root, "unexpected-slot");
        for (const directory of [unexpectedRoot, unexpectedSlot]) {
          mkdirSync(directory, { mode: 0o700 });
          writeFileSync(join(directory, "sentinel"), "preserve replacement bytes");
        }
        const discarded = await f.program(`${seedMirror}
const owner=createMirrorStaging(ctx.staging,ctx.repository);const source=seed(owner);
const stage={root:owner.staging.root,source,receipt:JSON.parse(fs.readFileSync(join(owner.staging.root,'staging.json'),'utf8'))};
owner.discard();
for(let i=1;i<32;i++)fs.mkdirSync(join(ctx.staging,'mirrors',String(i).padStart(64,'0')),{mode:0o700});
console.log(JSON.stringify(stage));`);
        expect(discarded.status, discarded.stderr).toBe(0);
        const victim = JSON.parse(discarded.stdout) as Stage;
        expect(existsSync(victim.root)).toBe(false);
        const slot = join(f.staging, "mirrors", stagedSlotKey(f.staging));
        const tombstone = disposalPath(f.staging, victim);
        const target = {
          "before-stage": join(slot, "stage"),
          stage: join(slot, "stage"),
          lock: join(slot, "lock"),
          slot,
        }[phase];
        const interrupted = await f.program(
          `await trimMirrorStaging(ctx.staging,${JSON.stringify(newcomer)},{minimumFreeBytes:0,reserveSlot:true});createMirrorStaging(ctx.staging,${JSON.stringify(newcomer)});throw new Error('empty-slot eviction did not reach teardown');`,
          `for(const method of ['rmSync','rmdirSync','unlinkSync']){const original=fs[method];fs[method]=(path,...args)=>{if(${JSON.stringify(phase)}==='before-stage'&&path===${JSON.stringify(target)})process.kill(process.pid,'SIGKILL');const result=original(path,...args);if(path===${JSON.stringify(target)})process.kill(process.pid,'SIGKILL');return result;};}`,
        );
        expect(interrupted.signal, interrupted.stderr).toBe("SIGKILL");
        expect(existsSync(tombstone)).toBe(true);
        const args = ["recover", victim.receipt.id];
        const invoke = (command: string[]) =>
          f.program(
            `process.exitCode=await runStagingCommand(${JSON.stringify(command)},ctx.staging,{binary:ctx.cli,cwd:ctx.repository});`,
          );
        expect(await inspectEntries(invoke, signal)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: victim.receipt.id, status: "candidate" }),
          ]),
        );

        if (phase !== "slot") {
          const adoption = await f.program(
            "const owner=createMirrorStaging(ctx.staging,ctx.repository);console.log(JSON.stringify({adopted:Boolean(owner)}));owner?.discard();",
          );
          expect(adoption.status, adoption.stdout + adoption.stderr).toBe(0);
          expect(JSON.parse(adoption.stdout)).toEqual({ adopted: false });
          expect(existsSync(victim.root)).toBe(false);
        }

        renameSync(unexpectedRoot, victim.root);
        const refusedRoot = await invoke(args);
        expect(refusedRoot.status, refusedRoot.stdout + refusedRoot.stderr).toBe(1);
        expect((JSON.parse(refusedRoot.stdout) as Recovery).recovered).toBe(false);
        expect(readFileSync(join(victim.root, "sentinel"), "utf8")).toBe(
          "preserve replacement bytes",
        );
        expect(existsSync(tombstone)).toBe(true);
        renameSync(victim.root, unexpectedRoot);

        const retainedSlot = join(f.root, "retained-slot");
        const hadSlot = existsSync(slot);
        if (hadSlot) {
          renameSync(slot, retainedSlot);
        }
        renameSync(unexpectedSlot, slot);
        const refusedSlot = await invoke(args);
        expect(refusedSlot.status, refusedSlot.stdout + refusedSlot.stderr).toBe(1);
        expect((JSON.parse(refusedSlot.stdout) as Recovery).recovered).toBe(false);
        expect(readFileSync(join(slot, "sentinel"), "utf8")).toBe("preserve replacement bytes");
        expect(existsSync(tombstone)).toBe(true);
        renameSync(slot, unexpectedSlot);
        if (hadSlot) {
          renameSync(retainedSlot, slot);
        }

        const successor = phase === "slot" ? (await idleMirrors(f, [f.source]))[0] : undefined;
        const recovered = await invoke(args);
        expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
        expect((JSON.parse(recovered.stdout) as Recovery).recovered).toBe(true);
        expect(existsSync(victim.root)).toBe(false);
        expect(existsSync(slot)).toBe(Boolean(successor));
        expect(existsSync(tombstone)).toBe(false);
        if (successor) {
          expect(f.receipt(successor)).toEqual(successor.receipt);
          expect(readFileSync(join(successor.source, "source.txt"), "utf8")).toBe(
            "uncommitted mirror source\n",
          );
        }
      }),
  );

  it.for([true, false].flatMap((receipt) => [true, false].map((locked) => ({ receipt, locked }))))(
    "retires an old disposal when a recorded successor reuses its inode (receipt=$receipt, locked=$locked)",
    async ({ receipt, locked }) =>
      withFixture("empty", async (f) => {
        const newcomer = f.createRepository("new-repository");
        const initial = await f.program(`${seedMirror}
const owner=createMirrorStaging(ctx.staging,ctx.repository);const source=seed(owner);
if(${receipt})owner.finish();
const stage={root:owner.staging.root,source,receipt:JSON.parse(fs.readFileSync(join(owner.staging.root,'staging.json'),'utf8'))};
if(!${receipt})owner.discard();
for(let i=1;i<32;i++)fs.mkdirSync(join(ctx.staging,'mirrors',String(i).padStart(64,'0')),{mode:0o700});
console.log(JSON.stringify(stage));`);
        expect(initial.status, initial.stderr).toBe(0);
        const victim = JSON.parse(initial.stdout) as Stage;
        const slot = join(f.staging, "mirrors", stagedSlotKey(f.staging));
        const before = lstatSync(slot);
        const saved = join(f.root, "empty-original-slot");
        const tombstone = disposalPath(f.staging, victim);
        const interrupted = await f.program(
          `await trimMirrorStaging(ctx.staging,${JSON.stringify(newcomer)},{minimumFreeBytes:0,reserveSlot:true});createMirrorStaging(ctx.staging,${JSON.stringify(newcomer)});throw new Error('disposal was not interrupted');`,
          `const remove=fs.rmdirSync;fs.rmdirSync=(path,...args)=>{if(path===${JSON.stringify(slot)}){fs.renameSync(path,${JSON.stringify(saved)});process.kill(process.pid,'SIGKILL');}return remove(path,...args);};`,
        );
        expect(interrupted.signal, interrupted.stderr).toBe("SIGKILL");
        expect(existsSync(victim.root)).toBe(false);
        expect(existsSync(tombstone)).toBe(true);
        expect(readdirSync(saved)).toEqual([]);
        const allocated = await f.program(
          `${seedMirror}
const owner=createMirrorStaging(ctx.staging,ctx.repository);const source=seed(owner);owner.finish();
console.log(JSON.stringify({root:owner.staging.root,source,receipt:JSON.parse(fs.readFileSync(join(owner.staging.root,'staging.json'),'utf8'))}));`,
          `const mkdir=fs.mkdirSync;fs.mkdirSync=(path,...args)=>{if(path===${JSON.stringify(slot)}){fs.renameSync(${JSON.stringify(saved)},path);return;}return mkdir(path,...args);};`,
        );
        expect(allocated.status, allocated.stderr).toBe(0);
        const successor = JSON.parse(allocated.stdout) as Stage;
        expect(successor.receipt.id).not.toBe(victim.receipt.id);
        expect(lstatSync(slot)).toMatchObject({ dev: before.dev, ino: before.ino });
        const release = locked ? holdDatabase(join(slot, "lock")) : () => {};
        try {
          const recovered = await f.recover(victim);
          expect(recovered.report.recovered).toBe(true);
          expect(existsSync(tombstone)).toBe(false);
          expect(lstatSync(slot)).toMatchObject({ dev: before.dev, ino: before.ino });
          expect(f.receipt(successor)).toEqual(successor.receipt);
          expect(readFileSync(join(successor.source, "source.txt"), "utf8")).toBe(
            "uncommitted mirror source\n",
          );
        } finally {
          release();
        }
      }),
  );

  it("seals and reuses a large cache database with bounded read buffers", async () =>
    withFixture("empty", async (f) => {
      const result = await f.program(`${seedMirror}
const {DatabaseSync}=await import('node:sqlite');
const owner=createMirrorStaging(ctx.staging,ctx.repository);seed(owner);
const path=join(owner.staging.root,'mirror.sqlite');fs.rmSync(path);
const database=new DatabaseSync(path);
database.exec('CREATE TABLE payload (bytes BLOB); INSERT INTO payload VALUES (zeroblob(65 * 1024 * 1024))');
database.close();
const bytes=fs.statSync(path).size;
const allocate=Buffer.alloc;
Buffer.alloc=(size,...args)=>{if(size>128*1024)throw new Error('unbounded cache allocation');return allocate(size,...args);};
try {
  owner.finish();
  const next=createMirrorStaging(ctx.staging,ctx.repository);
  if(!next?.reused||next.staging.root!==owner.staging.root)throw new Error('large cache was not reused');
  next.discard();
} finally { Buffer.alloc=allocate; }
console.log(JSON.stringify({bytes}));`);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).bytes).toBeGreaterThan(64 * 1024 * 1024);
    }));

  it.each(["prepared", "settled"])("hands off %s mirrors after preservation", async (state) =>
    withFixture("empty", async (f) => {
      const result = await f.program(`${seedMirror}
const first=createMirrorStaging(ctx.staging,ctx.repository);const source=seed(first);
const inode=fs.statSync(join(source,'source.txt')).ino;
const busy=createMirrorStaging(ctx.staging,ctx.repository)===undefined;
fs.mkdirSync(join(source,'.crabbox','runs'),{recursive:true});
fs.mkdirSync(join(source,'.crabbox','captures'));
fs.writeFileSync(join(source,'.crabbox','runs','output.log'),'native output');
if(${state === "settled"}){first.staging.admitted(captureClaimNamespace(source));first.staging.settled();}
const artifacts=preserveCrabboxArtifacts(source,ctx.repository);first.staging.preserved(artifacts);
first.finish();
const pruned=!fs.existsSync(join(source,'.crabbox'));
const preserved=fs.readFileSync(join(artifacts.destination.path,'runs','output.log'),'utf8')==='native output';
const next=createMirrorStaging(ctx.staging,ctx.repository);
const reused=next?.reused===true&&next.staging.root===first.staging.root;
const unchanged=fs.statSync(join(source,'source.txt')).ino===inode;
next?.discard();
console.log(JSON.stringify({busy,reused,unchanged,pruned,preserved,removed:!fs.existsSync(first.staging.root)}));`);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        busy: true,
        reused: true,
        unchanged: true,
        pruned: true,
        preserved: true,
        removed: true,
      });
    }),
  );

  it("records artifacts without advancing incomplete preparation or admitted users", async () =>
    withFixture("empty", async (f) => {
      const result = await f.program(`
const states=[];
for(const state of ['preparing','admitted']){
  const owner=createStaging(ctx.staging,ctx.repository);
  const source=join(owner.payload,'source');fs.mkdirSync(source);
  if(state==='admitted'){owner.prepared({files:[],deleted:[]});owner.admitted();}
  const artifacts=preserveCrabboxArtifacts(source,ctx.repository);owner.preserved(artifacts);
  const receipt=JSON.parse(fs.readFileSync(join(owner.root,'staging.json'),'utf8'));
  const saved=fs.readFileSync(join(owner.root,'artifacts-'+receipt.artifactManifest+'.json'));
  states.push({state:receipt.state,users:receipt.users,durable:receipt.durable,
    recorded:crypto.createHash('sha256').update(saved).digest('hex')===receipt.artifactManifest&&JSON.stringify(JSON.parse(saved))===JSON.stringify(artifacts)});
}
console.log(JSON.stringify(states));`);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([
        { state: "preparing", users: "none", durable: true, recorded: true },
        { state: "admitted", users: "admitted", durable: true, recorded: true },
      ]);
    }));

  it("preserves admitted, merely settled, and unverified writers instead of inferring idle authority", async () =>
    withFixture("empty", async (f) => {
      const result = await f.program(`${seedMirror}
const states=[];
for(const state of ['admitted','settled','writers']){
  const root=join(ctx.root,state);const owner=createMirrorStaging(root,ctx.repository);const source=seed(owner);
  if(state==='writers')owner.staging.hold('writers');
  else {owner.staging.admitted(captureClaimNamespace(source));if(state==='settled')owner.staging.settled();}
  owner.finish();
  const next=createMirrorStaging(root,ctx.repository);
  states.push({state,reused:next!==undefined,retained:fs.readFileSync(join(source,'source.txt'),'utf8')==='uncommitted mirror source\\n'});
}
const unsafe=createMirrorStaging(join(ctx.root,'unsafe-discard'),ctx.repository);const unsafeSource=seed(unsafe);
unsafe.staging.admitted(captureClaimNamespace(unsafeSource));
let refused=false;try{unsafe.discard();}catch{refused=true;}
if(!refused||!fs.existsSync(unsafeSource))throw new Error('admitted source was discarded');
const unknown=createMirrorStaging(join(ctx.root,'unknown-output'),ctx.repository);const unknownSource=seed(unknown);
fs.mkdirSync(join(unknownSource,'.crabbox'));fs.writeFileSync(join(unknownSource,'.crabbox','unowned'),'keep');
unknown.staging.admitted(captureClaimNamespace(unknownSource));unknown.staging.settled();
unknown.staging.preserved(preserveCrabboxArtifacts(unknownSource,ctx.repository));
unknown.finish();
if(fs.existsSync(unknown.staging.root))throw new Error('settled native state was retained instead of ordinary disposal');
const replacement=createMirrorStaging(join(ctx.root,'unknown-output'),ctx.repository);
if(!replacement||replacement.reused)throw new Error('disposed native state did not rebuild cold');replacement.discard();
const damaged=createMirrorStaging(join(ctx.root,'damaged-output'),ctx.repository);const damagedSource=seed(damaged);
fs.mkdirSync(join(damagedSource,'.crabbox','runs'),{recursive:true});
fs.writeFileSync(join(damagedSource,'.crabbox','runs','output.log'),'original');fs.writeFileSync(join(damagedSource,'.crabbox','state'),'native state');
damaged.staging.admitted(captureClaimNamespace(damagedSource));damaged.staging.settled();
damaged.staging.preserved(preserveCrabboxArtifacts(damagedSource,ctx.repository));
fs.writeFileSync(join(damagedSource,'.crabbox','runs','output.log'),'changed');
let held=false;try{damaged.finish();}catch{held=true;}
if(!held||!fs.existsSync(damaged.staging.root))throw new Error('unverified output was disposed');
console.log(JSON.stringify(states));`);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(
        ["admitted", "settled", "writers"].map((state) => ({
          state,
          reused: false,
          retained: true,
        })),
      );
    }));

  it("releases crashed kernel locks without treating an admitted crash as settled", async () =>
    withFixture("empty", async (f) => {
      const allocation = await f.program(
        "createMirrorStaging(ctx.staging,ctx.repository);throw new Error('allocation did not hold its lock');",
        `const {DatabaseSync}=await import('node:sqlite');
const execute=DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec=function(sql){const result=execute.call(this,sql);if(sql.includes('BEGIN EXCLUSIVE'))process.kill(process.pid,'SIGKILL');return result;};`,
      );
      expect(allocation.signal, allocation.stderr).toBe("SIGKILL");
      const afterAllocation = await f.program(`${seedMirror}
const owner=createMirrorStaging(ctx.staging,ctx.repository);seed(owner);owner.discard();`);
      expect(afterAllocation.status, afterAllocation.stderr).toBe(0);

      const idle = await f.program(
        `${seedMirror}
const owner=createMirrorStaging(ctx.staging,ctx.repository);const source=seed(owner);
const receipt=JSON.parse(fs.readFileSync(join(owner.staging.root,'staging.json'),'utf8'));
fs.writeSync(1,JSON.stringify({root:owner.staging.root,source,receipt}));
killOnRollback=true;owner.finish();throw new Error('idle owner unlocked without crashing');`,
        `const {DatabaseSync}=await import('node:sqlite');let killOnRollback=false;
const execute=DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec=function(sql){if(killOnRollback&&sql==='ROLLBACK')process.kill(process.pid,'SIGKILL');return execute.call(this,sql);};`,
      );
      expect(idle.signal, idle.stderr).toBe("SIGKILL");
      const idleStage = JSON.parse(idle.stdout) as Stage;
      expect((await f.recover(idleStage)).report.recovered).toBe(true);

      const admitted = await f.program(`${seedMirror}
const owner=createMirrorStaging(ctx.staging,ctx.repository);const source=seed(owner);
owner.staging.admitted(captureClaimNamespace(source));
const receipt=JSON.parse(fs.readFileSync(join(owner.staging.root,'staging.json'),'utf8'));
fs.writeSync(1,JSON.stringify({root:owner.staging.root,source,receipt}));process.kill(process.pid,'SIGKILL');`);
      expect(admitted.signal, admitted.stderr).toBe("SIGKILL");
      const admittedStage = JSON.parse(admitted.stdout) as Stage;
      expect((await f.recover(admittedStage)).report.recovered).toBe(false);
      const refused = await f.program(
        "if(createMirrorStaging(ctx.staging,ctx.repository)!==undefined)throw new Error('admitted mirror was adopted');",
      );
      expect(refused.status, refused.stderr).toBe(0);
      expect(readFileSync(join(admittedStage.source, "source.txt"), "utf8")).toBe(
        "uncommitted mirror source\n",
      );
    }));

  it("rebuilds corrupt cache or witness metadata without following a database symlink", async () =>
    withFixture("committed", async (f) => {
      const result = await f.program(`${seedMirror}
const outcomes=[];const secret=join(ctx.root,'outside');fs.writeFileSync(secret,'private sentinel');
for(const fault of ['missing','changed','symlink','witness','journal']){
  const root=join(ctx.root,fault);const owner=createMirrorStaging(root,ctx.repository);seed(owner);owner.finish();
  const database=join(owner.staging.root,'mirror.sqlite');
  if(fault==='changed')fs.writeFileSync(database,'corrupted cache');
  else if(fault==='witness'){
    const path=join(owner.staging.root,'staging.json');const receipt=JSON.parse(fs.readFileSync(path,'utf8'));
    receipt.witness={gitDir:join(ctx.repository,'.git'),ref:'refs/heads/main',commit:'0'.repeat(40)};
    fs.writeFileSync(path,JSON.stringify(receipt));
  }
  else if(fault==='journal')fs.writeFileSync(database+'-journal','unsettled data');
  else {fs.rmSync(database);if(fault==='symlink')fs.symlinkSync(secret,database);}
  const next=createMirrorStaging(root,ctx.repository);
  outcomes.push({fault,cold:next?.reused===false,replaced:next?.staging.root!==owner.staging.root,removed:!fs.existsSync(owner.staging.root)});
  next.discard();
}
console.log(JSON.stringify({outcomes,secret:fs.readFileSync(secret,'utf8')}));`);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        outcomes: ["missing", "changed", "symlink", "witness", "journal"].map((fault) => ({
          fault,
          cold: true,
          replaced: true,
          removed: true,
        })),
        secret: "private sentinel",
      });
    }));

  it("measures mirror payload bytes during preparation, including private Git files", async () =>
    withFixture("empty", async (f) => {
      const result = await f.program(`${seedMirror}
const owner=createMirrorStaging(ctx.staging,ctx.repository);const source=seed(owner);
fs.mkdirSync(join(source,'.git'));fs.writeFileSync(join(source,'.git','objects'),'private objects');
owner.staging.prepared({files:[],deleted:[]});owner.finish();
const receipt=JSON.parse(fs.readFileSync(join(owner.staging.root,'staging.json'),'utf8'));
console.log(JSON.stringify({bytes:receipt.mirror.payloadBytes,expected:fs.statSync(join(source,'source.txt')).size+fs.statSync(join(source,'.git','objects')).size}));`);
      expect(result.status, result.stderr).toBe(0);
      const measured = JSON.parse(result.stdout);
      expect(measured.bytes).toBe(measured.expected);
      expect(measured.bytes).toBeGreaterThan(0);
    }));

  it("expires idle mirrors and removes vanished sources without waiting for age or size", async () =>
    withFixture("empty", async (f) => {
      const result = await f.program(`${seedMirror}
const roots=[];
for(const kind of ['expired','missing','fresh']){
  const repo=join(ctx.root,kind);fs.mkdirSync(repo);
if(cp.spawnSync("git",["init","--quiet","--template=",repo]).status!==0)throw new Error("fixture Git init failed");
  const owner=createMirrorStaging(ctx.staging,repo);seed(owner);owner.finish();roots.push(owner.staging.root);
  const path=join(owner.staging.root,'staging.json'),receipt=JSON.parse(fs.readFileSync(path,'utf8'));
  if(kind==='expired')receipt.mirror.lastUsed=Date.now()-24*60*60*1000;
  delete receipt.mirror.payloadBytes;fs.writeFileSync(path,JSON.stringify(receipt));
  if(kind==='missing')fs.rmSync(repo,{recursive:true});
}
const report=await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});
console.log(JSON.stringify({report,surviving:roots.map(root=>fs.existsSync(root))}));`);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        report: { removed: 2, retained: 0, unknownBytes: 3 },
        surviving: [false, false, true],
      });
    }));

  it("trims above the byte budget, keeps the requested key last, and removes a sole oversized copy", async () =>
    withFixture("empty", async (f) => {
      const result = await f.program(`${seedMirror}
const other=join(ctx.root,'other');fs.mkdirSync(other);
if(cp.spawnSync('git',['init','--quiet','--template=',other]).status!==0)throw new Error('fixture Git init failed');
const roots=[];
for(const [repo,bytes] of [[ctx.repository,8*1024**3],[other,1024**3]]){
  const owner=createMirrorStaging(ctx.staging,repo);seed(owner);owner.finish();roots.push(owner.staging.root);
  const path=join(owner.staging.root,'staging.json'),receipt=JSON.parse(fs.readFileSync(path,'utf8'));
  receipt.mirror.payloadBytes=bytes;fs.writeFileSync(path,JSON.stringify(receipt));
}
await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});
const first=roots.map(root=>fs.existsSync(root));
const path=join(roots[0],'staging.json'),receipt=JSON.parse(fs.readFileSync(path,'utf8'));
receipt.mirror.payloadBytes++;fs.writeFileSync(path,JSON.stringify(receipt));
await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});
console.log(JSON.stringify({first,oversizedRetained:fs.existsSync(roots[0])}));`);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ first: [true, false], oversizedRetained: false });
    }));

  it("rechecks real free space after cleanup and bounds one pass to four victims", async () =>
    withFixture("empty", async (f) => {
      const result = await f.program(`${seedMirror}
const roots=[];
for(let i=0;i<6;i++){
  const repo=join(ctx.root,'old-'+i);fs.mkdirSync(repo);
if(cp.spawnSync("git",["init","--quiet","--template=",repo]).status!==0)throw new Error("fixture Git init failed");
  const owner=createMirrorStaging(ctx.staging,repo);seed(owner);owner.finish();roots.push(owner.staging.root);
}
fs.statfsSync=()=>({bavail:fs.existsSync(roots[0])?0:4*1024**3,bsize:1});syncBuiltinESMExports();
const pressure=await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:2*1024**3});
for(const root of roots.slice(1)){
  const path=join(root,'staging.json'),receipt=JSON.parse(fs.readFileSync(path,'utf8'));
  receipt.mirror.lastUsed=0;fs.writeFileSync(path,JSON.stringify(receipt));
}
const expired=await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});
console.log(JSON.stringify({pressure,expired,remaining:roots.filter(root=>fs.existsSync(root)).length}));`);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        pressure: { removed: 1, retained: 0, unknownBytes: 0 },
        expired: { removed: 4, retained: 0, unknownBytes: 0 },
        remaining: 1,
      });
    }));

  it("lets an admitted inspection finish beyond the pass budget without starting another", async () =>
    withFixture("empty", async (f) => {
      const result = await f.program(
        `${seedMirror}
const roots=[];
for(let i=0;i<2;i++){
  const repo=join(ctx.root,'slow-'+i);fs.mkdirSync(repo);
  if(cp.spawnSync('git',['init','--quiet','--template=',repo]).status!==0)throw new Error('fixture Git init failed');
  const owner=createMirrorStaging(ctx.staging,repo);seed(owner);owner.finish();roots.push(owner.staging.root);
  const path=join(owner.staging.root,'staging.json'),receipt=JSON.parse(fs.readFileSync(path,'utf8'));
  receipt.mirror.lastUsed=i;fs.writeFileSync(path,JSON.stringify(receipt));
}
const report=await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});
console.log(JSON.stringify({report,surviving:roots.map(root=>fs.existsSync(root))}));`,
        `const {registerHooks}=await import('node:module');
const {performance}=await import('node:perf_hooks');
globalThis.inspectionClock=0;
Object.defineProperty(performance,'now',{value:()=>globalThis.inspectionClock});
registerHooks({load(url,context,next){
  if(/[/]crabbox-staging-users[.](?:mjs|mts|js)$/.test(new URL(url).pathname))return {format:'module',shortCircuit:true,source:${JSON.stringify(
    `export async function verifyNoStagingUsers(){globalThis.inspectionClock+=6000;return {ok:true};}`,
  )}};
  return next(url,context);
}});`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        report: { removed: 1, retained: 0, unknownBytes: 0 },
        surviving: [false, true],
      });
    }));

  it("keeps held, interrupted, active and unknown mirrors under pressure", async () =>
    withFixture("empty", async (f) => {
      const result = await f.program(`${seedMirror}
const roots=[],owners=[];
for(const kind of ['held','recovery','active','unknown']){
  const repo=join(ctx.root,kind);fs.mkdirSync(repo);
if(cp.spawnSync("git",["init","--quiet","--template=",repo]).status!==0)throw new Error("fixture Git init failed");
  const owner=createMirrorStaging(ctx.staging,repo);seed(owner);roots.push(owner.staging.root);
  if(kind==='active'){owners.push(owner);continue;}
  if(kind==='held')owner.staging.hold('writers');
  owner.finish();
  if(kind==='recovery')fs.mkdirSync(join(owner.staging.root,'recovery.lock'));
  if(kind==='unknown')fs.writeFileSync(join(owner.staging.root,'staging.json'),'{}');
}
const report=await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:Number.MAX_SAFE_INTEGER});
console.log(JSON.stringify({report,surviving:roots.map(root=>fs.existsSync(root))}));
for(const owner of owners)owner.finish();`);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        report: { removed: 0, retained: 0, unknownBytes: 0 },
        surviving: [true, true, true, true],
      });
    }));

  it("frees slots held by stopped commands without removing their copies", async () =>
    withFixture("empty", async (f) => {
      const stopped = await f.program(`${seedMirror}
const old=[];
for(let i=0;i<32;i++){
  const repo=join(ctx.root,'old-'+i);fs.mkdirSync(repo);
  if(cp.spawnSync('git',['init','--quiet','--template=',repo]).status!==0)throw new Error('fixture Git init failed');
  const owner=createMirrorStaging(ctx.staging,repo);const source=seed(owner);
  owner.staging.admitted(captureClaimNamespace(source));owner.finish();
  old.push({root:owner.staging.root,id:JSON.parse(fs.readFileSync(join(owner.staging.root,'staging.json'),'utf8')).id});
}
console.log(JSON.stringify(old));`);
      expect(stopped.status, stopped.stderr).toBe(0);
      const old = JSON.parse(stopped.stdout) as { root: string; id: string }[];
      const result = await f.program(`${seedMirror}
const reused=[];
for(let run=0;run<2;run++){
  await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0,reserveSlot:true});
  const owner=createMirrorStaging(ctx.staging,ctx.repository);
  if(owner&&!owner.reused)seed(owner);
  else if(owner)owner.staging.prepared({files:[],deleted:[]});
  reused.push(owner?.reused);owner?.finish();
}
console.log(JSON.stringify(reused));`);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([false, true]);
      for (const copy of old) {
        expect(readFileSync(join(copy.root, "payload", "source", "source.txt"), "utf8")).toBe(
          "uncommitted mirror source\n",
        );
      }
      const inspected = await f.program(
        `process.exitCode=await runStagingCommand(['inspect',${JSON.stringify(old[0]!.id)}],ctx.staging,{binary:ctx.cli,cwd:ctx.repository});`,
      );
      expect(JSON.parse(inspected.stdout)).toMatchObject({
        eligible: false,
        reason: "Writer settlement was not recorded; PID absence does not authorize removal.",
      });
    }));

  it("keeps a slot until its released receipt is durable", async () =>
    withFixture("empty", async (f) => {
      const stopped = await f.program(`${seedMirror}
const owner=createMirrorStaging(ctx.staging,ctx.repository);const source=seed(owner);
owner.staging.admitted(captureClaimNamespace(source));owner.finish();`);
      expect(stopped.status, stopped.stderr).toBe(0);
      const slot = join(f.staging, "mirrors", stagedSlotKey(f.staging));
      const trim = `await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});`;
      const failSync = `fs.fsyncSync=()=>{throw Object.assign(new Error('fixture sync'),{code:'EINVAL'});};`;
      for (let attempt = 0; attempt < 2; attempt++) {
        const refused = await f.program(trim, failSync);
        expect(refused.status, refused.stderr).toBe(0);
        expect(existsSync(join(slot, "stage"))).toBe(true);
      }
      const freed = await f.program(trim);
      expect(freed.status, freed.stderr).toBe(0);
      expect(existsSync(slot)).toBe(false);
    }));

  it.each(["temporary receipt", "receipt", "slot"])(
    "finishes freeing a slot after a crash at the %s step",
    async (step) =>
      withFixture("empty", async (f) => {
        const stopped = await f.program(`${seedMirror}
const owner=createMirrorStaging(ctx.staging,ctx.repository);const source=seed(owner);
owner.staging.admitted(captureClaimNamespace(source));owner.finish();
console.log(JSON.stringify(owner.staging.root));`);
        expect(stopped.status, stopped.stderr).toBe(0);
        const root = JSON.parse(stopped.stdout) as string;
        const slot = join(f.staging, "mirrors", stagedSlotKey(f.staging));
        const crash =
          step === "temporary receipt"
            ? `const rename=fs.renameSync;fs.renameSync=(from,to)=>{if(to===${JSON.stringify(join(root, "staging.json"))})process.kill(process.pid,'SIGKILL');rename(from,to);};`
            : step === "receipt"
              ? `const rename=fs.renameSync;fs.renameSync=(from,to)=>{rename(from,to);if(to===${JSON.stringify(join(root, "staging.json"))})process.kill(process.pid,'SIGKILL');};`
              : `const rename=fs.renameSync;fs.renameSync=(from,to)=>{rename(from,to);if(from===${JSON.stringify(slot)})process.kill(process.pid,'SIGKILL');};`;
        const trim = `await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});`;
        const interrupted = await f.program(trim, crash);
        expect(interrupted.signal, interrupted.stderr).toBe("SIGKILL");
        const resumed = await f.program(trim);
        expect(resumed.status, resumed.stderr).toBe(0);
        expect(existsSync(slot)).toBe(false);
        expect(JSON.parse(readFileSync(join(root, "staging.json"), "utf8")).mirror.detached).toBe(
          true,
        );
        expect(existsSync(join(root, "payload", "source", "source.txt"))).toBe(true);
        expect(readdirSync(root).filter((name) => name.startsWith("."))).toEqual([]);
      }),
  );

  it("neither locks a healthy slot nor frees one with an interrupted removal", async () =>
    withFixture("empty", async (f) => {
      const other = f.createRepository("other-repository");
      await idleMirrors(f, [f.source, other]);
      const mirrors = join(f.staging, "mirrors");
      const [interrupted, healthy] = readdirSync(mirrors).filter(
        (name) => name !== ".allocation.lock",
      );
      rmSync(join(mirrors, interrupted!, "stage"));
      const result = await f.program(
        `await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});console.log(JSON.stringify({locks}));`,
        `const {DatabaseSync}=await import('node:sqlite');const execute=DatabaseSync.prototype.exec;let locks=0;
DatabaseSync.prototype.exec=function(sql){if(sql.includes('BEGIN EXCLUSIVE'))locks++;return execute.call(this,sql);};`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ locks: 0 });
      expect(readdirSync(join(mirrors, interrupted!))).toEqual(["lock"]);
      expect(existsSync(join(mirrors, healthy!, "stage"))).toBe(true);
    }));

  it("keeps a stopped slot whose receipt names another repository", async () =>
    withFixture("empty", async (f) => {
      const stopped = await f.program(`${seedMirror}
const owner=createMirrorStaging(ctx.staging,ctx.repository);const source=seed(owner);
owner.staging.admitted(captureClaimNamespace(source));owner.finish();
console.log(JSON.stringify(owner.staging.root));`);
      expect(stopped.status, stopped.stderr).toBe(0);
      const path = join(JSON.parse(stopped.stdout) as string, "staging.json");
      const receipt = JSON.parse(readFileSync(path, "utf8"));
      receipt.repository = join(f.root, "unrelated-missing-source");
      const changed = JSON.stringify(receipt);
      writeFileSync(path, changed);
      const slot = join(f.staging, "mirrors", stagedSlotKey(f.staging));
      const result = await f.program(
        `await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(path, "utf8")).toBe(changed);
      expect(existsSync(join(slot, "stage"))).toBe(true);
    }));

  it("stops freeing dead slots at the cleanup deadline and resumes on the next run", async () =>
    withFixture("empty", async (f) => {
      const stopped = await f.program(`${seedMirror}
for(const name of ['one','two','three']){
  const repo=join(ctx.root,name);fs.mkdirSync(repo);
  if(cp.spawnSync('git',['init','--quiet','--template=',repo]).status!==0)throw new Error('fixture Git init failed');
  const owner=createMirrorStaging(ctx.staging,repo);const source=seed(owner);
  owner.staging.admitted(captureClaimNamespace(source));owner.finish();
}`);
      expect(stopped.status, stopped.stderr).toBe(0);
      const trim = `await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});`;
      const slots = () =>
        readdirSync(join(f.staging, "mirrors")).filter((name) => name !== ".allocation.lock");
      const limited = await f.program(
        `${trim}console.log(JSON.stringify({lateReceipts}));`,
        `const rename=fs.renameSync,open=fs.openSync,now=performance.now.bind(performance);let late=0,lateReceipts=0;performance.now=()=>now()+late;
fs.openSync=(path,...args)=>{if(late&&typeof path==='string'&&basename(path)==='staging.json')lateReceipts++;return open(path,...args);};
fs.renameSync=(from,to)=>{rename(from,to);if(basename(to)==='staging.json')late=6000;};`,
      );
      expect(limited.status, limited.stderr).toBe(0);
      expect(JSON.parse(limited.stdout)).toEqual({ lateReceipts: 0 });
      expect(slots()).toHaveLength(2);
      const resumed = await f.program(trim);
      expect(resumed.status, resumed.stderr).toBe(0);
      expect(slots()).toHaveLength(0);
    }));

  it("keeps another warm slot available while a dead slot is being freed", async ({ signal }) =>
    withFixture("empty", async (f) => {
      const other = f.createRepository("other-repository");
      const [warm] = await idleMirrors(f, [other]);
      const stopped = await f.program(`${seedMirror}
const owner=createMirrorStaging(ctx.staging,ctx.repository);const source=seed(owner);
owner.staging.admitted(captureClaimNamespace(source));owner.finish();
console.log(JSON.stringify(owner.staging.root));`);
      expect(stopped.status, stopped.stderr).toBe(0);
      const receipt = join(JSON.parse(stopped.stdout) as string, "staging.json");
      const unlock = holdDatabase(join(f.root, "io-gate.sqlite"));
      try {
        const pending = f.program(
          `await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});`,
          blockingMirrorIo(
            f.root,
            `const rename=fs.renameSync;fs.renameSync=(from,to)=>{if(to===${JSON.stringify(receipt)})blockedIo();return rename(from,to);};`,
          ),
        );
        await f.waitForPhase(join(f.root, "io-ready"), pending, signal);
        const concurrent = await f.program(
          `const next=createMirrorStaging(ctx.staging,${JSON.stringify(other)});console.log(JSON.stringify({reused:next?.reused,root:next?.staging.root}));next?.discard();`,
        );
        expect(concurrent.status, concurrent.stderr).toBe(0);
        expect(JSON.parse(concurrent.stdout)).toEqual({ reused: true, root: warm!.root });
        expect(concurrent.stderr).not.toContain("waiting for source mirror allocation");
        unlock();
        const result = await pending;
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain("freed 1 source mirror slots");
      } finally {
        unlock();
      }
    }));

  it("does not bypass a held idle slot when admitting a 33rd key", async () =>
    withFixture("empty", async (f) => {
      const [stage] = await idleMirrors(f, [f.source], true);
      const unlock = holdDatabase(join(f.staging, "mirrors", stagedSlotKey(f.staging), "lock"));
      try {
        const result = await f.program(`
const repo=join(ctx.root,'new');fs.mkdirSync(repo);
if(cp.spawnSync('git',['init','--quiet','--template=',repo]).status!==0)throw new Error('fixture Git init failed');
const report=await trimMirrorStaging(ctx.staging,repo,{minimumFreeBytes:0,reserveSlot:true});
const next=createMirrorStaging(ctx.staging,repo);
console.log(JSON.stringify({report,allocated:Boolean(next)}));next?.discard();`);
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({
          report: { removed: 0, retained: 1, unknownBytes: 0 },
          allocated: false,
        });
        expect(existsSync(stage!.root)).toBe(true);
      } finally {
        unlock();
      }
    }));

  it("retains a refreshed receipt after user verification and preserves unreadable source paths", async () =>
    withFixture("empty", async (f) => {
      const [stage] = await idleMirrors(f, [f.source]);
      const receiptPath = join(stage!.root, "staging.json");
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
      receipt.mirror.lastUsed = 0;
      writeFileSync(receiptPath, JSON.stringify(receipt));
      const result = await f.program(
        `const report=await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});console.log(JSON.stringify(report));`,
        `const {registerHooks}=await import('node:module');
registerHooks({load(url,context,next){
  if(/[/]crabbox-staging-users[.](?:mjs|mts|js)$/.test(new URL(url).pathname))return {format:'module',shortCircuit:true,source:${JSON.stringify(
    `import fs from 'node:fs';export async function verifyNoStagingUsers(){const path=${JSON.stringify(receiptPath)};const receipt=JSON.parse(fs.readFileSync(path,'utf8'));receipt.mirror.lastUsed=Date.now();fs.writeFileSync(path,JSON.stringify(receipt));return {ok:true};}`,
  )}};
  return next(url,context);
}});`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ removed: 0, retained: 1, unknownBytes: 0 });
      expect(result.stderr).toContain("changed after cleanup selection");
      expect(existsSync(stage!.root)).toBe(true);
      expect(existsSync(join(stage!.root, "recovery.lock"))).toBe(false);
      const inaccessible = await f.program(
        `console.log(JSON.stringify(await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0})));`,
        `const stat=fs.lstatSync;fs.lstatSync=(path,...args)=>{if(path===ctx.repository)throw Object.assign(new Error('unreadable fixture'),{code:'EACCES'});return stat(path,...args);};`,
      );
      expect(inaccessible.status, inaccessible.stderr).toBe(0);
      expect(JSON.parse(inaccessible.stdout)).toEqual({ removed: 0, retained: 0, unknownBytes: 0 });
      expect(existsSync(stage!.root)).toBe(true);
      const mismatched = JSON.parse(readFileSync(receiptPath, "utf8"));
      mismatched.repository = join(f.root, "unrelated-missing-source");
      mismatched.mirror.lastUsed = 0;
      writeFileSync(receiptPath, JSON.stringify(mismatched));
      const refused = await f.program(
        `console.log(JSON.stringify(await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:Number.MAX_SAFE_INTEGER})));`,
      );
      expect(refused.status, refused.stderr).toBe(0);
      expect(JSON.parse(refused.stdout)).toEqual({ removed: 0, retained: 0, unknownBytes: 0 });
      expect(existsSync(stage!.root)).toBe(true);
    }));

  it("reclaims idle mirrors through explicit staging recovery", async () =>
    withFixture("empty", async (f) => {
      const result = await f.program(`${seedMirror}
const syncRoot=join(ctx.staging,'mîrror');fs.mkdirSync(syncRoot);
const owner=createMirrorStaging(syncRoot,ctx.repository);seed(owner);owner.finish();
const id=JSON.parse(fs.readFileSync(join(owner.staging.root,'staging.json'),'utf8')).id;
await runStagingCommand(['recover',id],syncRoot,{binary:ctx.cli,cwd:ctx.repository});
if(fs.existsSync(owner.staging.root))throw new Error('explicit recovery retained disposable mirror');`);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ recovered: true });
      expect(readFileSync(f.calls, "utf8")).toBe("");
    }));

  it("bounds protected allocations and skips a corrupt oldest mirror when evicting idle copies", async () =>
    withFixture("empty", async (f) => {
      const result = await f.program(`${seedMirror}
const protectedRoot=join(ctx.root,'protected');fs.mkdirSync(join(protectedRoot,'mirrors'),{recursive:true,mode:0o700});
for(let i=0;i<32;i++)fs.mkdirSync(join(protectedRoot,'mirrors',String(i).padStart(64,'0')),{mode:0o700});
const refused=createMirrorStaging(protectedRoot,ctx.repository)===undefined;
const namespaceVictim=join(ctx.root,'namespace-victim');fs.mkdirSync(namespaceVictim,{mode:0o700});
fs.writeFileSync(join(namespaceVictim,'sentinel'),'preserve victim');
const namespaceFallback=[];
for(const kind of ['symlink','file']){
  const root=join(ctx.root,'namespace-'+kind);fs.mkdirSync(root);
  if(kind==='symlink')fs.symlinkSync(namespaceVictim,join(root,'mirrors'));
  else fs.writeFileSync(join(root,'mirrors'),'preserve replacement');
  namespaceFallback.push(createMirrorStaging(root,ctx.repository)===undefined);
  if(kind==='symlink'&&fs.readlinkSync(join(root,'mirrors'))!==namespaceVictim)throw new Error('mirror namespace link changed');
}
if(fs.readFileSync(join(ctx.root,'namespace-file','mirrors'),'utf8')!=='preserve replacement')throw new Error('replacement namespace changed');
const old=[];
const corruptMetadata='artifacts-'+'0'.repeat(64)+'.json';
for(let i=0;i<33;i++){
  const repo=join(ctx.root,'repo-'+i);fs.mkdirSync(repo);
  const init=cp.spawnSync('git',['-C',repo,'init','--quiet','--template=']);if(init.status!==0)throw new Error('git init failed');
  if(i===32)await trimMirrorStaging(ctx.staging,repo,{minimumFreeBytes:0,reserveSlot:true});
  const owner=createMirrorStaging(ctx.staging,repo);seed(owner);owner.finish();old.push(owner.staging.root);
  const receiptPath=join(owner.staging.root,'staging.json');const receipt=JSON.parse(fs.readFileSync(receiptPath,'utf8'));
  receipt.mirror.lastUsed=Date.now()-1000+i;fs.writeFileSync(receiptPath,JSON.stringify(receipt));
  if(i===0)fs.writeFileSync(join(owner.staging.root,corruptMetadata),'malformed recovery metadata');
}
console.log(JSON.stringify({refused,namespaceFallback,namespaceVictimPreserved:fs.readdirSync(namespaceVictim).length===1&&fs.readFileSync(join(namespaceVictim,'sentinel'),'utf8')==='preserve victim',protectedSlots:fs.readdirSync(join(protectedRoot,'mirrors')).filter(name=>name!=='.allocation.lock').length,slots:fs.readdirSync(join(ctx.staging,'mirrors')).filter(name=>name!=='.allocation.lock').length,surviving:old.filter(path=>fs.existsSync(path)).length,newest:fs.existsSync(old[32]),corruptRetained:fs.readFileSync(join(old[0],corruptMetadata),'utf8')==='malformed recovery metadata',healthyVictimRemoved:!fs.existsSync(old[1])}));`);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        refused: true,
        namespaceFallback: [true, true],
        namespaceVictimPreserved: true,
        protectedSlots: 32,
        slots: 32,
        surviving: 32,
        newest: true,
        corruptRetained: true,
        healthyVictimRemoved: true,
      });
    }));
});

function orderedDirectories(names: string[], position: "first" | "last") {
  return `const order=${JSON.stringify(names)};const originalDirectory=fs.opendirSync;
fs.opendirSync=(path,...args)=>{const directory=originalDirectory(path,...args);if(resolve(path)===resolve(ctx.staging)){const entries=[];for(let entry;(entry=directory.readSync());)entries.push(entry);const rank=(name)=>{const index=order.indexOf(name);return index<0?${position === "first" ? "order.length" : "-1"}:index;};entries.sort((left,right)=>rank(left.name)-rank(right.name)||left.name.localeCompare(right.name));let next=0;directory.readSync=()=>entries[next++]??null;}return directory;};`;
}

describe.skipIf(process.platform === "win32")(
  "staging recovery through the real producer and wrapper",
  () => {
    it.runIf(process.platform === "linux" && lstatSync(tmpdir()).birthtimeMs > 0)(
      "checks birthtime after Linux device renumbering",
      async () =>
        withFixture("committed", async (f) => {
          const stage = await f.prepare();
          const path = join(stage.root, "staging.json");
          const receipt = JSON.parse(readFileSync(path, "utf8"));
          for (const identity of [
            receipt.syncRootIdentity,
            receipt.rootIdentity,
            receipt.payloadIdentity,
            receipt.claims.anchor,
          ]) {
            identity.dev = String(BigInt(identity.dev) + 1n);
            identity.stable.volume = "device:" + identity.dev;
          }
          const original = JSON.stringify(receipt);
          const payload = receipt.payloadIdentity.stable;
          payload.birthtimeNs = String(BigInt(payload.birthtimeNs) + 1n);
          writeFileSync(path, JSON.stringify(receipt));
          expect((await f.recover(stage)).report.reason).toContain("identity changed");
          writeFileSync(path, original);
          const { report } = await f.recover(stage);
          expect(report.recovered, report.reason).toBe(true);
          expect(existsSync(stage.root)).toBe(false);
        }),
    );

    it("locks a slot that still names a copy after its release was interrupted", async () =>
      withFixture("committed", async (f) => {
        const stopped = await f.prepare("", { reuseMirror: true });
        const slot = join(f.staging, "mirrors", stagedSlotKey(f.staging));
        const receipt = join(stopped.root, "staging.json");
        const interrupted = await f.program(
          `await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});`,
          `const rename=fs.renameSync;fs.renameSync=(from,to)=>{rename(from,to);if(to===${JSON.stringify(receipt)})process.kill(process.pid,'SIGKILL');};`,
        );
        expect(interrupted.signal, interrupted.stderr).toBe("SIGKILL");
        expect(JSON.parse(readFileSync(receipt, "utf8")).mirror.detached).toBe(true);
        expect(existsSync(join(slot, "stage"))).toBe(true);
        const unlock = holdDatabase(join(slot, "lock"));
        try {
          expect((await f.recover(stopped)).report.recovered).toBe(false);
          expect(existsSync(stopped.source)).toBe(true);
        } finally {
          unlock();
        }
        const { report } = await f.recover(stopped);
        expect(report.recovered, report.reason).toBe(true);
      }));

    it("recovers a copy that gave up its slot while a new copy holds that slot", async () =>
      withFixture("committed", async (f) => {
        const stopped = await f.prepare("", { reuseMirror: true });
        const slot = join(f.staging, "mirrors", stagedSlotKey(f.staging));
        const trimmed = await f.program(
          `await trimMirrorStaging(ctx.staging,ctx.repository,{minimumFreeBytes:0});`,
        );
        expect(trimmed.status, trimmed.stderr).toBe(0);
        expect(existsSync(slot)).toBe(false);
        const current = await f.prepare("", { reuseMirror: true });
        expect(current.root).not.toBe(stopped.root);
        const { report } = await f.recover(stopped);
        expect(report.recovered, report.reason).toBe(true);
        expect(existsSync(stopped.root)).toBe(false);
        expect(existsSync(current.source)).toBe(true);
        expect(readFileSync(join(slot, "stage"), "utf8").trim()).toBe(current.receipt.id);
      }));

    it(
      "recovers unchanged staging during shared Git writes in a large store and preserves changed staging",
      async () =>
        withFixture("committed", async (f) => {
          const before = f.git("rev-parse", "HEAD");
          f.git("repack", "-ad");
          const stage = await f.prepare();
          expect(stage.receipt).toMatchObject({
            version: 2,
            state: "prepared",
            users: "none",
            durable: true,
          });
          const index = join(stage.source, ".git", "index");
          const beforeIndex = readFileSync(index);
          f.git("-C", stage.source, "write-tree");
          f.git("-C", stage.source, "update-index", "--index-version=4");
          expect(readFileSync(index)).not.toEqual(beforeIndex);
          const stagedFile = join(stage.source, "source.txt");
          writeFileSync(stagedFile, "changed staged source\n");
          expect((await f.recover(stage)).report.recovered).toBe(false);
          expect(readFileSync(stagedFile, "utf8")).toBe("changed staged source\n");
          writeFileSync(stagedFile, "retained source\n");
          const marker = join(f.root, "shared-git-writes");
          const preload = join(f.root, "shared-git-writes.mjs");
          writeFileSync(
            preload,
            `import fs from "node:fs";
import cp from "node:child_process";
import {join,basename} from "node:path";
import {syncBuiltinESMExports} from "node:module";
const repo=${JSON.stringify(f.source)};
const fanout=join(repo,".git/objects/ab");
fs.mkdirSync(fanout,{recursive:true});
const loose=fs.lstatSync(join(repo,"source.txt"),{bigint:true});
const {readdirSync,opendirSync,lstatSync}=fs;
const name=i=>i.toString(16).padStart(38,"0");
let extra=250_001;
fs.readdirSync=(path,...args)=>path===fanout?Array.from({length:extra},(_,i)=>name(i)):readdirSync(path,...args);
fs.opendirSync=(path,...args)=>{
  const dir=opendirSync(path,...args);
  if(path===fanout){
    let i=0;
    dir.readSync=()=>i<extra?{name:name(i++)}:null;
  }
  return dir;
};
fs.lstatSync=(path,...args)=>typeof path==="string"&&path.startsWith(fanout+"/")?loose:lstatSync(path,...args);
const spawn=cp.spawn;
cp.spawn=(binary,args,options)=>{
  const child=spawn(binary,args,options);
  if(basename(binary)==="git"&&args.includes("fsck")){
    extra=0;
    const packs=join(repo,".git/objects/pack");
    const now=new Date(Date.now()+60000);
    for(const name of fs.readdirSync(packs)){if(name.endsWith(".pack"))fs.utimesSync(join(packs,name),now,now);}
    cp.execFileSync("git",["-C",repo,"update-ref","refs/heads/other-session",${JSON.stringify(before)}]);
    cp.execFileSync("git",["-C",repo,"config","branch.other-session.remote","."]);
    cp.execFileSync("git",["-C",repo,"config","branch.other-session.merge","refs/heads/main"]);
    cp.execFileSync("git",["-C",repo,"hash-object","-w","source.txt"]);
    fs.writeFileSync(${JSON.stringify(marker)},"shared Git writes completed");
  }
  return child;
};
syncBuiltinESMExports();
`,
          );
          const recovered = await f.recover(stage, [], preloadEnv(preload));
          expect(recovered.status, recovered.stderr + recovered.stdout).toBe(0);
          expect(existsSync(marker)).toBe(true);
          expect(recovered.report).toMatchObject({ id: stage.receipt.id, recovered: true });
          const policies = f.nodePolicies();
          expect(new Set(policies.map(({ entry }) => entry))).toEqual(
            new Set(["source-selection", "claims-cli"]),
          );
          for (const policy of policies) {
            expect(policy.nodeArgs, policy.entry).toEqual(resolveNodeCompilerArgs());
          }
          expect(readdirSync(f.staging)).toEqual([]);
          expect(readFileSync(join(f.source, "source.txt"), "utf8")).toBe("retained source\n");
          expect(f.git("rev-parse", "HEAD")).toBe(before);
          expect(f.git("status", "--porcelain")).toBe("");
        }),
      60_000,
    );

    it("preserves staging when retained object content changes during payload validation", async () =>
      withFixture("committed", async (f) => {
        f.git("-c", "pack.compression=0", "repack", "-ad", "--window=0");
        const stage = await f.prepare();
        const packs = join(f.source, ".git/objects/pack");
        const pack = join(
          packs,
          readdirSync(packs).find((name) => name.endsWith(".pack"))!,
        );
        const bytes = readFileSync(pack);
        const encoded = deflateSync(Buffer.from("retained source\n"), { level: 0 });
        const replacement = deflateSync(Buffer.from("modified source\n"), { level: 0 });
        const offset = bytes.indexOf(encoded);
        expect(offset).toBeGreaterThanOrEqual(0);
        expect(replacement.length).toBe(encoded.length);
        replacement.copy(bytes, offset);
        const corrupted = join(f.root, "changed-pack");
        writeFileSync(corrupted, bytes);
        const marker = join(f.root, "object-changed");
        const preload = join(f.root, "change-retained-object.mjs");
        writeFileSync(
          preload,
          `import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const open=fs.openSync;
fs.openSync=(path,...args)=>{
  const fd=open(path,...args);
  if(path===${JSON.stringify(join(stage.source, "source.txt"))}){
    const pack=${JSON.stringify(pack)};
    fs.chmodSync(pack,0o644);
    fs.copyFileSync(${JSON.stringify(corrupted)},pack);
    fs.chmodSync(pack,0o444);
    fs.writeFileSync(${JSON.stringify(marker)},"required object changed");
  }
  return fd;
};
syncBuiltinESMExports();
`,
        );
        const result = await f.recover(stage, [], preloadEnv(preload));
        expect(existsSync(marker)).toBe(true);
        expect(result.report).toMatchObject({
          recovered: false,
          reason: expect.stringContaining("raw object identity mismatch"),
        });
        expect(readFileSync(join(stage.source, "source.txt"), "utf8")).toBe("retained source\n");
        expect(existsSync(join(stage.root, "recovery.lock"))).toBe(false);
      }));

    it(
      "recovers legacy capsules after native sync writes their final transport tree",
      async () =>
        withFixture("committed", async (f) => {
          mkdirSync(join(f.source, "nested"));
          writeFileSync(join(f.source, "nested", "é.txt"), "nested source\n");
          writeFileSync(join(f.source, "nested.txt"), "sibling source\n");
          f.commit();
          const result = await f.program(`
const owner=createStaging(ctx.staging,ctx.repository);
const source=join(owner.payload,'source');
const git=(cwd,...args)=>cp.execFileSync('git',['-C',cwd,...args],{encoding:'utf8'});
git(ctx.repository,'clone','--quiet','--no-hardlinks',ctx.repository,source);
const files=git(source,'ls-files','--stage','-z').split('\\0').filter(Boolean).map(line=>{
  const [metadata,path]=line.split('\\t');const [mode,blob]=metadata.split(' ');return {path,mode,blob};
});
const bundle='.openclaw-crabbox-changed-gate.bundle';
git(source,'bundle','create',bundle,'--all');git(source,'add',bundle);
// The old producer sealed here; native SSH sync materialized the final root tree later.
owner.prepared({files,deleted:[]},{gitDir:join(ctx.repository,'.git'),ref:'refs/heads/main',commit:git(ctx.repository,'rev-parse','HEAD').trim()});
git(source,'write-tree');git(source,'update-index','--index-version=4');
fs.writeSync(1,JSON.stringify({root:owner.root,source,receipt:JSON.parse(fs.readFileSync(join(owner.root,'staging.json'),'utf8'))}));
process.kill(process.pid,'SIGKILL');`);
          expect(result.signal, result.stderr).toBe("SIGKILL");
          const stage = JSON.parse(result.stdout) as Stage;
          const index = join(stage.source, ".git", "index");
          const savedIndex = readFileSync(index);
          const manifest = readFileSync(join(stage.root, "manifest.json"));
          f.git("-C", stage.source, "update-index", "--force-remove", "source.txt");
          expect((await f.recover(stage)).report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("transport index no longer matches"),
          });
          writeFileSync(index, savedIndex);
          const unknown = join(f.root, "unknown-object");
          writeFileSync(unknown, "unrelated Git data must survive\n");
          const hash = f.git("-C", stage.source, "hash-object", "-w", unknown);
          const objectDirectory = join(stage.source, ".git", "objects", hash.slice(0, 2));
          const object = join(objectDirectory, hash.slice(2));
          const objectBytes = readFileSync(object);
          expect((await f.recover(stage)).report.recovered).toBe(false);
          expect(readFileSync(object)).toEqual(objectBytes);
          rmSync(object);
          if (readdirSync(objectDirectory).length === 0) {
            rmSync(objectDirectory, { recursive: true });
          }
          expect(readFileSync(join(stage.root, "manifest.json"))).toEqual(manifest);
          const recovered = await f.recover(stage);
          expect(recovered.report.recovered, recovered.stdout + recovered.stderr).toBe(true);
          expect(existsSync(stage.root)).toBe(false);
          expect(readFileSync(join(f.source, "source.txt"), "utf8")).toBe("retained source\n");
        }),
      60_000,
    );

    it(
      "keeps preparation callbacks and additional Git workspaces held without disabling them",
      async () =>
        withFixture("committed", async (f) => {
          const config = join(f.root, "home", ".gitconfig");
          const callback = join(f.root, "callback.sh");
          const localRecoveryGuard = join(f.root, "local-recovery-guard.mjs");
          writeFileSync(
            localRecoveryGuard,
            String.raw`import { registerHooks } from "node:module";
registerHooks({ load(url, context, nextLoad) {
  const path = new URL(url).pathname;
  if (/\/plugin-sdk\/process-runtime\.(?:ts|js)$/.test(path)) {
    throw new Error("Protected local recovery loaded the command runtime");
  }
  return nextLoad(url, context);
} });
`,
          );
          const localRecoveryEnv = preloadEnv(localRecoveryGuard);
          writeFileSync(callback, "#!/bin/sh\nprintf 'fixture-token\\000'\n", { mode: 0o700 });
          let first: Stage | undefined;
          for (const [section, key] of [
            ["core", "fsmonitor"],
            ["core", "hooksPath"],
            ['filter "fixture"', "process"],
            ["diff", "external"],
          ] as const) {
            f.stage(`${section}.${key}`);
            const bytes = `[${section}]\n${key} = ${JSON.stringify(callback)}\n`;
            writeFileSync(config, bytes);
            if (section.startsWith("filter ")) {
              f.stage("filter.process-unused");
              const unused = await f.prepare();
              expect(unused.receipt.hold).toBeUndefined();
              expect((await f.recover(unused)).report.recovered).toBe(true);
              writeFileSync(join(f.source, ".gitattributes"), "source.txt filter=fixture\n");
              f.stage("filter.process-used");
            }
            const stage = await f.prepare(
              admit +
                "cap.staging.settled();cap.staging.hold('artifacts');cap.staging.hold('claims');",
            );
            first ??= stage;
            expect(stage.receipt).toMatchObject({
              version: 2,
              state: "settled",
              users: "settled",
              hold: "writers",
            });
            const recovery = await f.wrapper(["recover", stage.receipt.id], localRecoveryEnv);
            expect(recovery.status, recovery.stderr).toBe(1);
            expect(recovery.stdout, recovery.stderr).not.toBe("");
            expect(JSON.parse(recovery.stdout)).toMatchObject({
              recovered: false,
              reason: expect.stringContaining("settlement is unverified"),
            });
            expect(readFileSync(config, "utf8")).toBe(bytes);
            if (section.startsWith("filter ")) {
              f.stage("filter.process-deleted-source");
              const sourceFile = join(f.source, "source.txt");
              const retained = readFileSync(sourceFile);
              rmSync(sourceFile);
              const deleted = await f.prepare();
              expect(deleted.receipt.hold).toBe("writers");
              expect(
                JSON.parse(readFileSync(join(deleted.root, "manifest.json"), "utf8")).source
                  .deleted,
              ).toContain("source.txt");
              expect((await f.recover(deleted)).report.recovered).toBe(false);
              writeFileSync(sourceFile, retained);
            }
            rmSync(join(f.source, ".gitattributes"), { force: true });
          }
          for (const driver of ["unset", "unspecified"]) {
            f.stage(`filter-${driver}`);
            writeFileSync(config, `[filter "${driver}"]\nprocess = ${JSON.stringify(callback)}\n`);
            writeFileSync(join(f.source, ".gitattributes"), `source.txt filter=${driver}\n`);
            expect(f.git("check-attr", "filter", "--", "source.txt")).toBe(
              `source.txt: filter: ${driver}`,
            );
            const ambiguous = await f.prepare();
            expect(ambiguous.receipt.hold).toBe("writers");
            expect((await f.recover(ambiguous)).report.recovered).toBe(false);
          }
          rmSync(join(f.source, ".gitattributes"));
          f.stage("fsmonitor-disabled");
          writeFileSync(config, "[core]\nfsmonitor = false\n");
          expect((await f.recover(first!)).report.recovered).toBe(false);
          const disabled = await f.prepare();
          expect(disabled.receipt.hold).toBeUndefined();
          expect((await f.recover(disabled)).report.recovered).toBe(true);
          f.stage("additional-git-workspace");
          const additional = await f.prepare("", { localGitSeed: true });
          expect(additional.receipt.hold).toBe("writers");
          expect((await f.recover(additional)).report.recovered).toBe(false);
          f.stage("old-receipt");
          const earlier = await f.prepare();
          writeFileSync(
            join(earlier.root, "staging.json"),
            JSON.stringify({ ...f.receipt(earlier), version: 1 }),
          );
          expect((await f.recover(earlier)).report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("invalid metadata"),
          });
        }),
      120_000,
    );

    it(
      "holds admitted writers and requires explicit retry for settled diagnostics",
      async ({ signal }) =>
        withFixture("committed", async (f) => {
          const admitted = await f.prepare(admit + diagnostics);
          const held = await f.recover(admitted);
          expect(held.report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("settlement was not recorded"),
          });
          expect(readFileSync(join(admitted.source, ".crabbox/runs/lease/output.bin"))).toEqual(
            artifactBytes,
          );
          const settled = await f.prepare(admit + diagnostics + "cap.staging.settled();");
          const entries = await inspectEntries(f.wrapper, signal);
          expect(entries.find((entry) => entry.id === settled.receipt.id)?.status).toBe(
            "protected",
          );
          expect(existsSync(join(f.source, ".crabbox/wrapper-artifacts"))).toBe(false);
          const recovered = await f.recover(settled);
          expect(recovered.report.recovered, recovered.stdout + recovered.stderr).toBe(true);
          const [destination] = readdirSync(join(f.source, ".crabbox/wrapper-artifacts"));
          expect(
            readFileSync(
              join(f.source, ".crabbox/wrapper-artifacts", destination!, "runs/lease/output.bin"),
            ),
          ).toEqual(artifactBytes);
          expect(existsSync(admitted.root)).toBe(true);
        }),
      90_000,
    );

    it(
      "recovers settled diagnostics after the linked worktree and its branch are gone",
      async () =>
        withFixture("committed", async (f) => {
          const checkout = join(f.root, "task");
          f.git("worktree", "add", "-b", "task", checkout);
          const stage = await f.prepare(admit + diagnostics + "cap.staging.settled();" + preserve, {
            before: `ctx.repository=${JSON.stringify(checkout)};`,
          });
          f.git("worktree", "remove", "--force", checkout);
          f.git("branch", "-D", "task");
          const result = await f.recover(stage, [
            "--witness-repo",
            f.source,
            "--witness-ref",
            "refs/heads/main",
          ]);
          expect(result.report.recovered, result.stdout + result.stderr).toBe(true);
          expect(existsSync(stage.root)).toBe(false);
          expect(existsSync(checkout)).toBe(false);
          const retained = join(f.source, ".git/.crabbox/wrapper-artifacts");
          const [saved] = readdirSync(retained);
          expect(readFileSync(join(retained, saved!, "runs/lease/output.bin"))).toEqual(
            artifactBytes,
          );
        }),
      90_000,
    );

    it(
      "refuses to replace recorded diagnostics with missing or changed staging files",
      async () =>
        withFixture("committed", async (f) => {
          const stage = await f.prepare(admit + diagnostics + "cap.staging.settled();" + preserve);
          const output = join(stage.source, ".crabbox/runs/lease/output.bin");
          rmSync(stage.destination!, { recursive: true });
          rmSync(output);
          expect((await f.recover(stage)).report.recovered).toBe(false);
          writeFileSync(output, "wrong");
          expect((await f.recover(stage)).report.recovered).toBe(false);
          writeFileSync(output, artifactBytes);
          expect((await f.recover(stage)).report.recovered).toBe(true);
          expect(existsSync(stage.root)).toBe(false);
        }),
      90_000,
    );

    it(
      "reconciles only independently retained added outputs and resumes interrupted removal",
      async () =>
        withFixture("committed", async (f) => {
          const output = ".openclaw/tmp/failure.bin";
          const stage = await f.prepare(
            admit +
              diagnostics +
              "cap.staging.settled();" +
              `fs.mkdirSync(join(cap.directory,'.openclaw','tmp'),{recursive:true});fs.writeFileSync(join(cap.directory,${JSON.stringify(output)}),Buffer.from([0,255,128,10,65]));`,
          );
          const manifest = readFileSync(join(stage.root, "manifest.json"));
          const witness = f.createRepository("retained-output");
          writeFileSync(join(witness, "source.txt"), "retained source\n");
          f.commit(witness);
          const selected = ["--witness-repo", witness, "--witness-ref", "refs/heads/main"];
          expect((await f.recover(stage, selected)).report.recovered).toBe(false);
          expect(readFileSync(join(stage.source, output))).toEqual(artifactBytes);
          mkdirSync(join(witness, ".openclaw/tmp"), { recursive: true });
          writeFileSync(join(witness, output), "wrong output");
          f.commit(witness);
          expect((await f.recover(stage, selected)).report.recovered).toBe(false);
          writeFileSync(join(witness, output), artifactBytes, { mode: 0o755 });
          chmodSync(join(witness, output), 0o755);
          f.commit(witness);
          expect((await f.recover(stage, selected)).report.recovered).toBe(false);
          chmodSync(join(witness, output), 0o644);
          f.commit(witness);
          writeFileSync(join(stage.source, "source.txt"), "changed sealed source\n");
          expect((await f.recover(stage, selected)).report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("changed or gained an entry"),
          });
          writeFileSync(join(stage.source, "source.txt"), "retained source\n");
          const link = join(stage.source, "unrecorded-link");
          symlinkSync(output, link);
          expect((await f.recover(stage, selected)).report.recovered).toBe(false);
          rmSync(link);
          expect(readFileSync(join(stage.root, "manifest.json"))).toEqual(manifest);
          const interrupted = await f.program(
            `process.exitCode=await runStagingCommand(['recover',${JSON.stringify(stage.receipt.id)},...${JSON.stringify(selected)}],ctx.staging,{binary:ctx.cli,cwd:ctx.repository});`,
            `const originalRm=fs.rmSync;fs.rmSync=(path,options)=>{if(path===${JSON.stringify(join(stage.root, "payload"))}){originalRm(${JSON.stringify(join(stage.source, output))});throw new Error('fixture interrupted output removal');}return originalRm(path,options);};`,
          );
          expect(JSON.parse(interrupted.stdout)).toMatchObject({
            recovered: false,
            reason: "fixture interrupted output removal",
          });
          expect(f.receipt(stage).state).toBe("removing");
          expect((await f.recover(stage)).report.recovered).toBe(true);
          expect(existsSync(stage.root)).toBe(false);
          expect(readFileSync(join(witness, output))).toEqual(artifactBytes);
          expect(readFileSync(join(witness, "source.txt"), "utf8")).toBe("retained source\n");
        }),
      90_000,
    );

    it(
      "holds corrupted preserved artifacts during interrupted removal recovery",
      async () =>
        withFixture("committed", async (f) => {
          const stage = await f.prepare(
            admit + diagnostics + "cap.staging.settled();" + preserve + interruptedRemoval("none"),
          );
          const saved = join(stage.destination!, "runs/lease/output.bin");
          writeFileSync(saved, "changed saved diagnostics");
          const result = (await f.recover(stage)).report;
          expect(result).toMatchObject({
            recovered: false,
            reason: expect.stringMatching(/artifact/i),
          });
          expect(existsSync(stage.root)).toBe(true);
          expect(readFileSync(saved, "utf8")).toBe("changed saved diagnostics");
          expect(readFileSync(join(stage.source, ".crabbox/runs/lease/output.bin"))).toEqual(
            artifactBytes,
          );
          expect(readdirSync(join(f.source, ".crabbox/wrapper-artifacts"))).toHaveLength(1);
        }),
      90_000,
    );

    it(
      "retries preservation after artifact evidence was written but its receipt update failed",
      async () =>
        withFixture("committed", async (f) => {
          const stage = await f.prepare(
            admit +
              diagnostics +
              "cap.staging.settled();" +
              `
artifacts=preserveCrabboxArtifacts(cap.directory,ctx.repository);
const originalRename=fs.renameSync;let interrupted=false;
fs.renameSync=(from,to)=>{if(to===join(cap.staging.root,'staging.json')){interrupted=true;throw new Error('fixture interrupted artifact publication');}return originalRename(from,to);};
syncBuiltinESMExports();try{cap.staging.preserved(artifacts);}catch(error){if(!interrupted)throw error;}finally{fs.renameSync=originalRename;syncBuiltinESMExports();}
if(!interrupted)throw new Error('fixture did not interrupt artifact publication');`,
          );
          expect(stage.receipt.state).toBe("settled");
          expect(
            readdirSync(stage.root).filter((name) => /^artifacts-[a-f0-9]{64}\.json$/u.test(name)),
          ).toHaveLength(1);
          const output = join(stage.source, ".crabbox/runs/lease/output.bin");
          writeFileSync(output, "wrong");
          expect((await f.recover(stage)).report.recovered).toBe(false);
          writeFileSync(output, artifactBytes);
          expect((await f.recover(stage)).report.recovered).toBe(true);
          expect(existsSync(stage.root)).toBe(false);
          expect(readFileSync(join(stage.destination!, "runs/lease/output.bin"))).toEqual(
            artifactBytes,
          );
        }),
      90_000,
    );

    it(
      "holds claim-bound stages and changed namespaces without rewriting claims",
      async ({ signal }) =>
        withFixture("committed", async (f) => {
          const bound = await f.prepare();
          f.inventory([{ leaseId: "cbx_bound_fixture", repoRoot: bound.source }]);
          const held = await f.recover(bound);
          expect(held.report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("cbx_bound_fixture"),
          });
          expect(f.receipt(bound).hold).toBe("claims");
          expect(existsSync(bound.root)).toBe(true);
          f.inventory();
          expect(
            (await inspectEntries(f.wrapper, signal)).find((entry) => entry.id === bound.receipt.id)
              ?.status,
          ).toBe("protected");
          expect((await f.recover(bound)).report.recovered).toBe(true);
          const changed = await f.prepare();
          const calls = readFileSync(f.calls, "utf8");
          const wrongNamespace = await f.recover(changed, [], {
            XDG_STATE_HOME: join(f.root, "other-state"),
          });
          expect(wrongNamespace.report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("location changed"),
          });
          expect(readFileSync(f.calls, "utf8")).toBe(calls);
          expect((await f.recover(changed)).report.recovered).toBe(true);
          for (const line of readFileSync(f.calls, "utf8").trim().split("\n")) {
            expect(JSON.parse(line)).toEqual(["claims", "list", "--json"]);
          }
        }),
      120_000,
    );

    it(
      "allows only expected omissions after interrupted removal",
      async () =>
        withFixture("committed", async (f) => {
          const premature = await f.prepare();
          rmSync(join(premature.source, "source.txt"));
          expect((await f.recover(premature)).report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("missing before disposal"),
          });
          for (const removed of ["file", "payload"] as const) {
            const partial = await f.prepare(interruptedRemoval(removed));
            expect(partial.receipt.state).toBe("removing");
            const recovered = await f.recover(partial);
            expect(recovered.report.recovered, recovered.stdout + recovered.stderr).toBe(true);
          }
          const added = await f.prepare(interruptedRemoval("file"));
          writeFileSync(join(added.source, "unexpected.txt"), "new bytes must survive\n");
          expect((await f.recover(added)).report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("gained an entry"),
          });
          expect(readFileSync(join(added.source, "unexpected.txt"), "utf8")).toBe(
            "new bytes must survive\n",
          );
        }),
      120_000,
    );

    it(
      "requires an independent retained ref with exact dirty bytes, modes, symlinks, and deletions",
      async () =>
        withFixture("committed", async (f) => {
          writeFileSync(join(f.source, "exec.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
          symlinkSync("source.txt", join(f.source, "link"));
          writeFileSync(join(f.source, "removed.txt"), "old source\n");
          f.commit();
          writeFileSync(join(f.source, "source.txt"), "unique dirty source\n");
          rmSync(join(f.source, "removed.txt"));
          const stage = await f.prepare("", {
            paths: ["source.txt", "exec.sh", "link", "removed.txt"],
          });
          expect(lstatSync(join(stage.source, "exec.sh")).mode & 0o100).toBe(0o100);
          expect(readlinkSync(join(stage.source, "link"))).toBe("source.txt");
          expect((await f.recover(stage)).report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("source.txt"),
          });
          const witness = f.createRepository("retained-source");
          writeFileSync(join(witness, "source.txt"), "unique dirty source\n");
          writeFileSync(join(witness, "exec.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
          symlinkSync("wrong-target", join(witness, "link"));
          writeFileSync(join(witness, "unselected.txt"), "additional retained paths are allowed\n");
          f.commit(witness);
          const selected = ["--witness-repo", witness, "--witness-ref", "refs/heads/main"];
          expect((await f.recover(stage, selected)).report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("exec.sh"),
          });
          chmodSync(join(witness, "exec.sh"), 0o755);
          f.commit(witness);
          expect((await f.recover(stage, selected)).report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("link"),
          });
          rmSync(join(witness, "link"));
          symlinkSync("source.txt", join(witness, "link"));
          writeFileSync(join(witness, "removed.txt"), "deletion must also be retained\n");
          f.commit(witness);
          expect((await f.recover(stage, selected)).report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("deletion"),
          });
          rmSync(join(witness, "removed.txt"));
          f.commit(witness);
          rmSync(f.source, { recursive: true });
          const recovered = await f.recover(stage, selected);
          expect(recovered.report.recovered, recovered.stdout + recovered.stderr).toBe(true);
          expect(readFileSync(join(witness, "source.txt"), "utf8")).toBe("unique dirty source\n");
          expect(existsSync(f.source)).toBe(false);
        }),
      120_000,
    );

    it(
      "protects live or uncertain owner PIDs, substituted paths, and retained recovery locks",
      async () =>
        withFixture("committed", async (f) => {
          const stage = await f.prepare();
          const receiptFile = join(stage.root, "staging.json"),
            original = readFileSync(receiptFile, "utf8");
          writeFileSync(
            receiptFile,
            JSON.stringify({ ...JSON.parse(original), ownerPid: process.pid }),
          );
          expect((await f.recover(stage)).report.reason).toContain("live or cannot be checked");
          writeFileSync(receiptFile, original);
          const uncertain = await f.program(
            `process.exitCode=await runStagingCommand(['recover',${JSON.stringify(stage.receipt.id)}],ctx.staging,{binary:ctx.cli,cwd:ctx.repository});`,
            `const originalKill=process.kill;process.kill=(pid,signal)=>{if(pid===${stage.receipt.ownerPid}&&signal===0)throw Object.assign(new Error('fixture denied owner lookup'),{code:'EPERM'});return originalKill(pid,signal);};`,
          );
          expect(JSON.parse(uncertain.stdout)).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("cannot be checked"),
          });
          const lock = join(stage.root, "recovery.lock");
          mkdirSync(lock);
          writeFileSync(
            join(lock, "owner.json"),
            JSON.stringify({ pid: stage.receipt.ownerPid, generation: "interrupted-fixture" }),
          );
          expect((await f.recover(stage)).report.reason).toContain("interrupted recovery");
          expect(existsSync(lock)).toBe(true);
          const replaced = await f.prepare(),
            saved = replaced.root + "-saved";
          const bytes = readFileSync(join(replaced.root, "staging.json"));
          renameSync(replaced.root, saved);
          mkdirSync(replaced.root);
          writeFileSync(join(replaced.root, "staging.json"), bytes);
          expect((await f.recover(replaced)).report).toMatchObject({ recovered: false });
          expect(readFileSync(join(saved, "payload/source/source.txt"), "utf8")).toBe(
            "retained source\n",
          );
        }),
      120_000,
    );

    it(
      "drains interrupted witness verification and allows a fresh recovery",
      async ({ signal }) =>
        withFixture("committed", async (f) => {
          const stage = await f.prepare();
          const ready = join(f.root, "witness-ready");
          const draining = join(f.root, "witness-draining");
          const release = join(f.root, "witness-release");
          const git = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
          expect(git).not.toBe("");
          const gatedGit = join(f.root, "bin", "git");
          writeFileSync(
            gatedGit,
            `#!/usr/bin/env node
import fs from 'node:fs';
import {spawn} from 'node:child_process';
${fixtureReceiptClientSource(getReceipts().endpoint)}
const args=process.argv.slice(2);
const run=()=>{const child=spawn(${JSON.stringify(git)},args,{stdio:'inherit',env:{...process.env,PATH:${JSON.stringify(process.env.PATH)}}});child.on('exit',(code)=>process.exit(code??1));};
if(args.includes('fsck')&&!fs.existsSync(${JSON.stringify(release)})){
  let interrupted=false;
  process.on('SIGTERM',()=>{interrupted=true;fs.writeFileSync(${JSON.stringify(draining)},'draining');sendReceipt(${JSON.stringify(draining)},'ready');});
  fs.writeFileSync(${JSON.stringify(ready)},String(process.pid));
  sendReceipt(${JSON.stringify(ready)},'ready');
  const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);if(interrupted)process.exit(0);else run();}},10);
}else run();
`,
            { mode: 0o700 },
          );
          const recovering = f.wrapper(["recover", stage.receipt.id]);
          try {
            await f.waitForPhase(ready, recovering, signal, true);
            const lock = join(stage.root, "recovery.lock");
            const ownerBytes = readFileSync(join(lock, "owner.json"), "utf8");
            const owner = JSON.parse(ownerBytes);
            const verifierPid = Number(readFileSync(ready, "utf8"));
            process.kill(-owner.pid, "SIGTERM");
            await f.waitForPhase(draining, recovering, signal, true);
            expect(() => process.kill(verifierPid, 0)).not.toThrow();
            expect(existsSync(lock), "own recovery lock must remain while verifier drains").toBe(
              true,
            );
            expect(readFileSync(join(lock, "owner.json"), "utf8")).toBe(ownerBytes);
            expect(readFileSync(join(stage.source, "source.txt"), "utf8")).toBe(
              "retained source\n",
            );
            writeFileSync(release, "release");
            const result = await recovering;
            expect(() => process.kill(verifierPid, 0)).toThrow();
            expect(result.status, result.stdout + result.stderr).toBe(143);
            expect(existsSync(lock), result.stderr).toBe(false);
            expect(readFileSync(join(stage.source, "source.txt"), "utf8")).toBe(
              "retained source\n",
            );
            expect(JSON.parse(result.stdout)).toMatchObject({ recovered: false });
          } finally {
            writeFileSync(release, "release");
            await recovering;
          }
          expect((await f.recover(stage)).report.recovered).toBe(true);
        }),
      120_000,
    );

    it.each(["staging", "idle mirror"])(
      "retains %s recovery protection after unjoined user inspection",
      async (kind) =>
        withFixture("committed", async (f) => {
          const idle = kind === "idle mirror";
          const stage = idle ? (await idleMirrors(f, [f.source], true))[0]! : await f.prepare();
          const marker = join(f.root, "unjoined-user-inspection");
          const preload = join(f.root, "unjoined-user-inspection.mjs");
          writeFileSync(
            preload,
            `import {registerHooks} from 'node:module';
registerHooks({load(url,context,nextLoad){
  if(/[/]crabbox-staging-users[.](?:mjs|mts|js)$/.test(new URL(url).pathname)){
    return {format:'module',shortCircuit:true,source:${JSON.stringify(
      `import fs from 'node:fs';export async function verifyNoStagingUsers(){fs.writeFileSync(${JSON.stringify(marker)},'unjoined');return {ok:false,reason:'fixture user inspection settlement is unknown',unjoined:true};}`,
    )}};
  }
  return nextLoad(url,context);
}});
`,
          );
          const recovered = await f.recover(stage, [], preloadEnv(preload));
          expect(existsSync(marker)).toBe(true);
          expect(recovered.report.recovered).toBe(false);
          const lock = join(stage.root, "recovery.lock", "owner.json");
          const owner = readFileSync(lock, "utf8");
          expect((await f.recover(stage)).report.recovered).toBe(false);
          if (idle) {
            const allocation = await f.program(`
const same=createMirrorStaging(ctx.staging,ctx.repository);
if(same)throw new Error('unjoined mirror was reused');
const other=join(ctx.root,'other-repository');fs.mkdirSync(other);
const init=cp.spawnSync('git',['-C',other,'init','--quiet','--template=']);
if(init.status!==0)throw new Error('fixture Git init failed');
await trimMirrorStaging(ctx.staging,other,{minimumFreeBytes:0,reserveSlot:true});
const evicted=createMirrorStaging(ctx.staging,other);
if(evicted)throw new Error('unjoined mirror was evicted');
`);
            expect(allocation.status, allocation.stderr).toBe(0);
          }
          expect(readFileSync(lock, "utf8")).toBe(owner);
          expect(readFileSync(join(stage.source, "source.txt"), "utf8")).toBe(
            idle ? "uncommitted mirror source\n" : "retained source\n",
          );
        }),
      120_000,
    );

    it(
      "allows only one concurrent recovery owner and detects changed receipts during verification",
      async ({ signal }) =>
        withFixture("committed", async (f) => {
          const stage = await f.prepare(),
            gate = { ready: join(f.root, "claims-ready"), release: join(f.root, "claims-release") };
          f.inventory([], gate);
          const first = f.recover(stage);
          await f.waitForPhase(gate.ready, first, signal, true);
          expect((await f.recover(stage)).report.reason).toContain("interrupted recovery");
          writeFileSync(gate.release, "release");
          expect((await first).report.recovered).toBe(true);
          f.inventory();
          const changed = await f.prepare();
          const changedGate = {
            ready: join(f.root, "changed-claims-ready"),
            release: join(f.root, "changed-claims-release"),
          };
          f.inventory([], changedGate);
          const recovering = f.recover(changed);
          await f.waitForPhase(changedGate.ready, recovering, signal, true);
          writeFileSync(
            join(changed.root, "staging.json"),
            JSON.stringify({ ...f.receipt(changed), hold: "writers" }),
          );
          writeFileSync(changedGate.release, "release");
          expect((await recovering).report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("ownership changed"),
          });
          expect(existsSync(changed.root)).toBe(true);
        }),
      120_000,
    );

    it(
      "protects FIFO receipts without reading or replacing them",
      async () =>
        withFixture("committed", async (f) => {
          f.stage("prepare-fifo");
          const fifo = await f.prepare(),
            receipt = join(fifo.root, "staging.json");
          rmSync(receipt);
          f.stage("mkfifo");
          const made = await f.command("mkfifo", [receipt]);
          expect(made.status, made.stderr).toBe(0);
          f.stage("recover-fifo");
          expect((await f.recover(fifo)).report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("invalid metadata"),
          });
          expect(lstatSync(receipt).isFIFO()).toBe(true);
        }),
      90_000,
    );

    it(
      "keeps real full-worktree registrations and hook outputs protected",
      async () =>
        withFixture("committed", async (f) => {
          const hook = join(f.source, ".git/hooks/post-checkout");
          mkdirSync(join(f.source, ".git/hooks"), { recursive: true });
          writeFileSync(hook, "#!/bin/sh\nprintf 'hook-owned bytes' > hook-output.txt\n", {
            mode: 0o700,
          });
          const created = await f.program(
            `const owner=createStaging(ctx.staging,ctx.repository,'worktree');const source=join(owner.payload,'source');const added=cp.spawnSync('git',['-C',ctx.repository,'worktree','add','--detach',source,'HEAD'],{stdio:'pipe'});if(added.status!==0)throw new Error(added.stderr.toString());owner.admitted(captureClaimNamespace(source));owner.settled();owner.preserved(preserveCrabboxArtifacts(source,ctx.repository));fs.writeSync(1,JSON.stringify({root:owner.root,source,receipt:JSON.parse(fs.readFileSync(join(owner.root,'staging.json'),'utf8'))}));process.kill(process.pid,'SIGKILL');`,
          );
          expect(created.signal, created.stderr).toBe("SIGKILL");
          const stage = JSON.parse(created.stdout) as Stage;
          const registered = f.git("worktree", "list", "--porcelain");
          expect(registered).toContain(stage.source);
          expect((await f.recover(stage)).report).toMatchObject({
            recovered: false,
            reason: expect.stringContaining("hooks or filters"),
          });
          expect(f.git("worktree", "list", "--porcelain")).toBe(registered);
          expect(readFileSync(join(stage.source, "hook-output.txt"), "utf8")).toBe(
            "hook-owned bytes",
          );
        }),
      90_000,
    );

    it(
      "shows a legacy discovery cursor as protected and recovers only the selected ID",
      async ({ signal }) =>
        withFixture("committed", async (f) => {
          const stage = await f.prepare(),
            cursor = join(f.staging, "openclaw-crabbox-sync-discovery");
          mkdirSync(cursor);
          writeFileSync(join(cursor, "operator-note"), "unknown cursor bytes\n");
          expect(await inspectEntries(f.wrapper, signal)).toContainEqual(
            expect.objectContaining({
              id: "openclaw-crabbox-sync-discovery",
              status: "protected",
            }),
          );
          expect(existsSync(stage.root)).toBe(true);
          expect((await f.recover(stage)).report.recovered).toBe(true);
          expect(readdirSync(cursor)).toEqual(["operator-note"]);
          expect(readFileSync(join(cursor, "operator-note"), "utf8")).toBe(
            "unknown cursor bytes\n",
          );
        }),
      60_000,
    );

    it(
      "pages through protected staging without recovering unrelated candidates",
      async () =>
        withFixture("committed", async (f) => {
          const stage = await f.prepare("", {
            before: "for(let i=0;i<64;i++)createStaging(ctx.staging,ctx.repository,'worktree');",
          });
          const collect = `const pages=[];let after;const output=console.log;
for(let page=0;page<128;page++){
  let printed;console.log=value=>{printed=value;};
  try{await runStagingCommand(['inspect',...(after?['--after',after]:[])],ctx.staging,{binary:ctx.cli,cwd:ctx.repository});}finally{console.log=output;}
  const inspection=JSON.parse(printed);pages.push(inspection);
  if(!inspection.incomplete)break;
  if(!inspection.nextCursor||inspection.nextCursor===after)throw new Error('inspection did not advance');
  after=inspection.nextCursor;
}
console.log(JSON.stringify(pages));`;
          const slowClock =
            "const {performance:clock}=await import('node:perf_hooks');let now=0;clock.now=()=>(now+=1_000);";
          for (const prelude of ["", slowClock]) {
            const result = await f.program(
              collect,
              prelude + orderedDirectories([basename(stage.root)], "last"),
            );
            expect(result.status, result.stderr).toBe(0);
            const pages = JSON.parse(result.stdout) as Inspection[];
            expect(pages.length).toBeGreaterThan(1);
            expect(pages.at(-1)?.incomplete).toBe(false);
            for (const page of pages) {
              expect(page.entries.length).toBeLessThanOrEqual(64);
            }
            expect(pages.flatMap((page) => page.entries)).toContainEqual(
              expect.objectContaining({ id: stage.receipt.id, status: "candidate" }),
            );
          }
          expect(existsSync(stage.root)).toBe(true);
          expect(readFileSync(f.calls, "utf8")).toBe("");
          expect((await f.recover(stage)).report.recovered).toBe(true);
          expect(existsSync(stage.root)).toBe(false);
        }),
      90_000,
    );
  },
);
