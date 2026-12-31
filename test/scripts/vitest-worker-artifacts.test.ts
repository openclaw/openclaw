import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { convertPathToPattern } from "tinyglobby";
import { describe, expect, vi } from "vitest";
import { parseCLI } from "vitest/node";
import { decodeTestObservations } from "../../scripts/lib/ci-test-observations.mjs";
import { parseVitestExecutionArgs } from "../../scripts/lib/vitest-cli.mts";
import { createVitestResourceOwner } from "../../scripts/lib/vitest-resource-ownership.mts";
import { stripVitestAnsi } from "../../scripts/lib/vitest-unhandled-errors.mts";
import {
  resolveVitestWorkerDeclaration,
  verifyVitestWorkerArtifacts,
} from "../../scripts/lib/vitest-worker-artifacts.mts";
import { resolveVitestSpawnParams, spawnWatchedVitestProcess } from "../../scripts/run-vitest.mts";
import { createVitestProcessCompletion } from "../../scripts/vitest-process-group.mts";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
  type FixtureReceiptChannel,
} from "../helpers/fixture-receipts.js";
import { awaitGateBeforeSettlement, createDeferred, withinTest } from "../helpers/promise.js";
import { runNodeScript } from "../helpers/run-node-script.js";
import { fixturePreloadArgs } from "./fixtures/ci-fixture-runtime.cjs";
import { copyCompiledFsSafeRuntimeFixture } from "./fs-safe-package.test-support.js";
import { testRunnerFixtureEnv } from "./prepared-script-wrapper.test-support.js";
import {
  createPreparedWorkerCompiler,
  interceptCompilerBuild,
} from "./vitest-worker-artifacts.prepared.test-support.js";
import {
  createWorkerArtifactTest,
  fixtureFileBeforeSettlement,
  preparationClient,
  workerBorrowingProbe,
  workerProbe,
  writeFixture,
  writeWorkerProbe,
} from "./vitest-worker-artifacts.test-support.js";

const root = process.cwd();
const preparedCompiler = createPreparedWorkerCompiler();
const it = createWorkerArtifactTest(preparedCompiler.env);
it.beforeAll(() => preparedCompiler.prepare());
it.afterAll(() => preparedCompiler.cleanup());
let receipts: FixtureReceiptChannel;
it.beforeAll(async () => {
  receipts = await openFixtureReceiptChannel();
  return () => receipts.close();
});

const compilerModule = "scripts/lib/vitest-worker-run.mts";
const compilerEntry = "scripts/lib/vitest-worker-compiler.mts";
const artifactsModule = "scripts/lib/vitest-worker-artifacts.mts";

function heldWorkerBorrowingProbe(directory: string) {
  const observed = path.join(directory, "generations.jsonl");
  const test = writeFixture(
    directory,
    "held-borrower.test.ts",
    `
    ${fixtureReceiptClientSource(receipts.endpoint)}
    import fs from 'node:fs';
    import {it,expect} from 'vitest';
    import {runtimeProcessEntrypoints} from ${JSON.stringify(path.join(root, "src/infra/runtime-process-entrypoints.ts"))};
    import {resolveRuntimeWorkerUrl} from ${JSON.stringify(path.join(root, "src/infra/runtime-worker-url.ts"))};
    const generation = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.sqliteReadOnly);
    const preparedAtCollection = fs.existsSync(generation);
    it('holds the compiled generation until the real borrower is stopped',async()=>{
      expect(generation.pathname.endsWith('/dist/infra/sqlite-readonly-location.worker.js')).toBe(true);
      expect(preparedAtCollection).toBe(true);
      fs.appendFileSync(${JSON.stringify(observed)},JSON.stringify(generation.href)+'\\n');
      sendReceipt(${JSON.stringify(observed)},'written');
      await awaitRelease(${JSON.stringify(observed)},'finish');
    });
  `,
  );
  const config = writeFixture(
    directory,
    "vitest.config.mts",
    `
    import {sharedVitestConfig as shared} from ${JSON.stringify(pathToFileURL(path.join(root, "test/vitest/vitest.shared.config.ts")).href)};
    const project = {extends:false,plugins:shared.plugins,resolve:shared.resolve,test:{name:'second',environment:shared.test.environment,include:[${JSON.stringify(convertPathToPattern(test))}],pool:'forks',maxWorkers:1,testTimeout:shared.test.testTimeout}};
    export default {root:${JSON.stringify(root)},plugins:shared.plugins,test:{projects:[project]}};
  `,
  );
  return { config };
}

describe.concurrent("fresh compiled subprocess invocation", () => {
  it("keeps source-host SDK imports native in compiled subprocesses", ({ workerArtifacts }) =>
    workerArtifacts.fixtureLifetime.run(() => {
      const { node } = workerArtifacts.createFixtureCommands();
      const fixture = workerArtifacts.fixtureDirectory();
      return preparedCompiler.use(async (directory, track) => {
        const probe = writeFixture(
          fixture,
          "native-sdk-worker.mjs",
          `
          import assert from 'node:assert/strict';
          import {parentPort,workerData} from 'node:worker_threads';
          await import(workerData.entry);
          const {tryNativeRequireModule}=await import(workerData.nativeRequire);
          for (const sdk of workerData.sdks) {
            const native=tryNativeRequireModule(sdk);
            assert(native.ok,'source-host SDK must load natively: '+sdk);
            const imported=await import(sdk);
            assert.equal(native.moduleExport,imported,'source SDK must retain one module identity');
            const alias='openclaw/plugin-sdk/'+sdk.slice(sdk.lastIndexOf('/')+1,-3);
            assert.equal(await import(alias),imported,'source SDK aliases must retain native identity');
          }
          parentPort.postMessage('native-sdk-ready');
          parentPort.close();
          `,
        );
        const completion = node(
          [
            "--input-type=module",
            "--eval",
            `
            import assert from 'node:assert/strict';
            import path from 'node:path';
            import {pathToFileURL} from 'node:url';
            import {MessagePort,Worker} from 'node:worker_threads';
            const [probe,directory,root]=process.argv.slice(1);
            for(const entry of [
              'infra/sqlite-store.worker.js',
              'state/openclaw-state.worker.js',
              'commands/doctor-database-engine-inspection.worker.js',
              'snapshot/database-backup.worker.js',
              'infra/database-engine/port-command.entry.worker.js',
              'cli/daemon-cli.js',
            ]) {
              const worker=new Worker(pathToFileURL(probe),{
                execArgv:[],
                env:{...process.env,NODE_OPTIONS:'',TSX_TSCONFIG_PATH:path.join(root,'tsconfig.json')},
                workerData:{
                  entry:pathToFileURL(path.join(directory,'dist',entry)).href,
                  nativeRequire:pathToFileURL(path.join(root,'src/plugins/native-module-require.ts')).href,
                  sdks:['sqlite-worker-runtime.ts','time-runtime.ts'].map(sdk=>
                    pathToFileURL(path.join(root,'src/plugin-sdk',sdk)).href),
                },
              });
              try {
                const ready=await new Promise((resolve,reject)=>{
                  worker.on('message',message=>{
                    // The real SQLite worker publishes its diagnostic port before the SDK proof.
                    if(message?.status==='memory') {
                      assert(message.port instanceof MessagePort);
                      assert(Array.isArray(message.postgresBridgeCounters));
                      message.port.close();
                      return;
                    }
                    resolve(message);
                  });
                  worker.once('error',reject);
                  worker.once('exit',code=>reject(new Error('worker exited before SDK proof: '+code)));
                });
                assert.equal(ready,'native-sdk-ready');
              } finally {await worker.terminate();}
            }
            `,
            probe,
            directory,
            root,
          ],
          root,
        );
        const result = await track(completion);
        expect(result.code, result.stderr + result.stdout).toBe(0);
      });
    }));

  it("uses installed fs-safe packages from compiled subprocesses", ({ workerArtifacts }) =>
    workerArtifacts.fixtureLifetime.run(() => {
      const { node } = workerArtifacts.createFixtureCommands();
      const relocated = fs.realpathSync(
        workerArtifacts.fixtureLifetime.createTempDir("worker-package-proof-"),
      );
      const native = path.join(relocated, "node_modules/@openclaw/fs-safe/node_modules");
      return preparedCompiler.use(async (directory, track) => {
        const { nativePackages } = await copyCompiledFsSafeRuntimeFixture(directory, relocated);
        expect(nativePackages.length).toBeGreaterThan(0);
        const probe = async (name: string, mode: string | undefined, outcome: string) => {
          const rootDir = path.join(relocated, name);
          fs.mkdirSync(rootDir);
          const completion = node(
            [
              "--input-type=module",
              "--eval",
              `
            import assert from 'node:assert/strict';
            import fs from 'node:fs';
            import path from 'node:path';
            import {createRequire} from 'node:module';
            import {pathToFileURL} from 'node:url';
            const [entry,rootDir,outcome,native] = process.argv.slice(1);
            const {root} = await import(pathToFileURL(entry));
            const scoped = await root(rootDir);
            if (outcome === 'missing') {
              await assert.rejects(scoped.write('proof.txt','native proof'),error => {
                assert.equal(error.code,'helper-unavailable');
                assert.equal(error.cause?.code,'MODULE_NOT_FOUND');
                return true;
              });
              assert.deepEqual(fs.readdirSync(rootDir),[]);
            } else {
              await scoped.write('proof.txt','native proof');
              await scoped.create('created.txt','create proof');
              assert.equal(fs.readFileSync(path.join(rootDir,'proof.txt'),'utf8'),'native proof');
              assert.equal(fs.readFileSync(path.join(rootDir,'created.txt'),'utf8'),'create proof');
              if (outcome === 'native') {
                await scoped.move('created.txt','moved.txt');
                assert.equal(fs.existsSync(path.join(rootDir,'created.txt')),false);
                assert.equal(fs.readFileSync(path.join(rootDir,'moved.txt'),'utf8'),'create proof');
              } else {
                await assert.rejects(scoped.move('created.txt','moved.txt'),{code:'helper-unavailable'});
                assert.equal(fs.readFileSync(path.join(rootDir,'created.txt'),'utf8'),'create proof');
                assert.equal(fs.existsSync(path.join(rootDir,'moved.txt')),false);
              }
            }
            const loaded = Object.keys(createRequire(import.meta.url).cache).filter(file=>file.endsWith('fs-safe-native.node'));
            assert.equal(loaded.length,outcome === 'native' ? 1 : 0);
            if (loaded.length) assert(loaded[0].startsWith(native+path.sep));
            console.log(JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,outcome,loaded}));
            `,
              path.join(relocated, "dist/plugin-sdk/file-access-runtime.js"),
              rootDir,
              outcome,
              native,
            ],
            relocated,
            {
              PATH: process.env.PATH,
              SystemRoot: process.env.SystemRoot,
              WINDIR: process.env.WINDIR,
              HOME: relocated,
              USERPROFILE: relocated,
              TMPDIR: relocated,
              TMP: relocated,
              TEMP: relocated,
              OPENCLAW_FS_SAFE_NATIVE_MODE: mode,
            },
          );
          const result = await track(completion);
          expect(result.code, result.stderr + result.stdout).toBe(0);
          console.log(name, result.stdout.trim());
        };
        const joinProbes = async (probes: Promise<void>[]) => {
          const results = await Promise.allSettled(probes);
          for (const result of results) {
            if (result.status === "rejected") {
              throw result.reason;
            }
          }
        };
        await joinProbes([
          probe("default", undefined, "native"),
          ...["off", "auto", "require"].map((mode) =>
            probe(mode, mode, mode === "off" ? "fallback" : "native"),
          ),
        ]);
        for (const nativePackage of nativePackages) {
          fs.rmSync(nativePackage.root, { recursive: true });
        }
        await joinProbes([
          probe("missing-require", "require", "missing"),
          ...["off", "auto"].map((mode) => probe(`missing-${mode}`, mode, "fallback")),
        ]);
      });
    }));

  it.for([
    { preset: "full", alterOutput: false },
    { preset: "full", alterOutput: true },
    { preset: "tooling", alterOutput: false },
  ])(
    "publishes one verified $preset compiler manifest (altered output: $alterOutput)",
    ({ preset, alterOutput }, { workerArtifacts }) =>
      workerArtifacts.fixtureLifetime.run(async () => {
        const { node } = workerArtifacts.createFixtureCommands();
        const directory = workerArtifacts.fixtureDirectory();
        const altered = path.join(directory, "altered");
        const writes = path.join(directory, "manifest-writes.json");
        const owner = workerArtifacts.createWorkerRun();
        try {
          const preload = writeFixture(
            directory,
            "compiler-fault.mjs",
            interceptCompilerBuild(
              directory,
              `
        import fs from 'node:fs';
        import path from 'node:path';
        const manifestPath = ${JSON.stringify(path.join(owner.descriptor.directory, "manifest.json"))};
        const publications = [];
        let serializations = 0;
        const stringify = JSON.stringify;
        JSON.stringify = (value, ...options) => {
          if (value?.inputs && value?.outputs && typeof value.identity === 'string' && typeof value.durationMs === 'number') serializations++;
          return stringify(value, ...options);
        };
        const writeFile = fs.writeFileSync;
        fs.writeFileSync = (filename, contents, ...options) => {
          const result = writeFile(filename, contents, ...options);
          if (filename === manifestPath) publications.push(Buffer.byteLength(contents));
          return result;
        };
        process.on('exit', () => writeFile(${JSON.stringify(writes)}, stringify({publications, serializations})));
        export async function build(options) {
          const result = await compile(options);
          if (${alterOutput}) {
            fs.appendFileSync(path.join(options.outDir,options.unbundle?'src/infra/runtime-process-entrypoints.js':'infra/runtime-process-entrypoints.js'),'altered after compile');
            fs.writeFileSync(${JSON.stringify(altered)},'compiler returned');
          }
          return result;
        }
        `,
            ),
          );
          const result = await node([
            ...fixturePreloadArgs(preload),
            path.join(root, compilerEntry),
            owner.descriptor.directory,
            ...(preset === "tooling" ? ["--preset=tooling"] : []),
          ]);
          const publication: { publications: number[]; serializations: number } = JSON.parse(
            fs.readFileSync(writes, "utf8"),
          );
          const manifestPath = path.join(owner.descriptor.directory, "manifest.json");
          if (alterOutput) {
            expect(result.code).not.toBe(0);
            expect(result.stderr).toContain("Compiled subprocess artifact changed");
            expect(fs.readFileSync(altered, "utf8")).toBe("compiler returned");
            expect(fs.existsSync(manifestPath)).toBe(false);
            expect(publication).toEqual({ publications: [], serializations: 0 });
          } else {
            expect(result.code, result.stderr).toBe(0);
            await verifyVitestWorkerArtifacts(owner.descriptor.directory);
            expect(publication).toEqual({
              publications: [fs.statSync(manifestPath).size],
              serializations: 1,
            });
            const bootstrap = path.join(
              owner.descriptor.directory,
              "dist/legacy-finalizer/scripts/lib/vitest-worker-bootstrap.mts",
            );
            for (const prior of [undefined, 7]) {
              const cli = writeFixture(
                directory,
                "broken-cli.mjs",
                `${prior === undefined ? "" : `process.exitCode = ${prior};\n`}throw new Error("owned copied CLI failure");\n`,
              );
              const failed = await node([
                bootstrap,
                owner.descriptor.directory,
                ...(preset === "tooling" ? ["--worker-preset=tooling"] : []),
                cli,
              ]);
              expect(failed.code, failed.stderr).toBe(prior ?? 2);
              expect(failed.stderr).toContain("owned copied CLI failure");
              expect(failed.stderr.match(/^\[.*\] FAILED \(exit \d+\)$/gmu) ?? []).toEqual([]);
            }
          }
        } finally {
          await owner.dispose();
        }
        expect(fs.existsSync(owner.descriptor.directory)).toBe(false);
      }),
  );

  it
    .runIf(process.platform !== "win32")
    .for(["close before ready", "cancel while compiling", "terminated group", "uncertain output"])(
    "owns the real compiler lifetime: %s",
    (mode, { workerArtifacts, signal, onTestFinished }) =>
      workerArtifacts.fixtureLifetime.run(async () => {
        const { node } = workerArtifacts.createFixtureCommands();
        const directory = workerArtifacts.fixtureDirectory();
        const outerRoot = path.join(directory, "outer-custody");
        const compilerRoot = path.join(directory, "compiler-custody");
        let outerResources: ReturnType<typeof createVitestResourceOwner> | undefined;
        if (mode === "uncertain output") {
          fs.mkdirSync(outerRoot);
          fs.mkdirSync(compilerRoot);
          outerResources = createVitestResourceOwner(outerRoot);
          createVitestResourceOwner(compilerRoot);
        }
        const preload = writeFixture(
          directory,
          "compiler-lifetime.mjs",
          interceptCompilerBuild(
            directory,
            `
      import fs from 'node:fs';
      import path from 'node:path';
      import {spawn} from 'node:child_process';
      import {syncFixtureBuiltinExports} from ${JSON.stringify(new URL("./fixtures/ci-fixture-runtime.cjs", import.meta.url).href)};
      const directory=${JSON.stringify(directory)}, mode=${JSON.stringify(mode)};
      const record=(name,value)=>fs.writeFileSync(path.join(directory,name),value);
      const write=fs.writeFileSync;
      const gate=()=>new Promise(resolve=>{
        const poll=setInterval(()=>{
          if(fs.existsSync(path.join(directory,'release'))) {clearInterval(poll);resolve();}
        },5);
        process.once('SIGTERM',()=>{
          record('cancel-read',fs.readFileSync(path.join(directory,'input'),'utf8'));
          clearInterval(poll);process.exit(0);
        });
      });
      let leafSpawned=false; // One descendant per compiler, across every build phase.
      export async function build(options) {
        const result=await compile(options);
        if(mode==='cancel while compiling') {
          const waiting=gate();
          record('compiling',String(process.pid));
          await waiting;
        } else if((mode==='terminated group' || mode==='uncertain output') && !leafSpawned) {
          leafSpawned=true;
          const leaf=spawn(process.execPath,['--input-type=module','--eval',\`
            import fs from 'node:fs';
            const poll=setInterval(()=>{
              if(!fs.existsSync(\${JSON.stringify(path.join(directory,'leaf-release'))})) return;
              fs.accessSync(\${JSON.stringify(process.argv[2])});
              // Existence is readiness: publish only the completed receipt.
              const receipt=\${JSON.stringify(path.join(directory,'leaf-read'))};
              fs.writeFileSync(receipt+'.tmp','retained input');
              fs.renameSync(receipt+'.tmp',receipt);
              clearInterval(poll);
            },5);
            fs.writeFileSync(\${JSON.stringify(path.join(directory,'leaf-pid'))},String(process.pid));
            process.send('ready');process.disconnect();
          \`],{detached:mode==='uncertain output',stdio:['ignore','inherit','inherit','ipc']});
          await new Promise((resolve,reject)=>{leaf.once('message',resolve);leaf.once('error',reject);});
          leaf.unref();
        }
        return result;
      }
      fs.writeFileSync=(filename,...args)=>{
        const result=write(filename,...args);
        if(path.basename(String(filename))==='manifest.json' && mode==='close before ready') {
          record('compiled',String(process.pid));void gate();
        }
        return result;
      };
      syncFixtureBuiltinExports();
    `,
          ),
        );
        const driver = writeFixture(
          directory,
          "compiler-owner.mjs",
          `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import cp from 'node:child_process';
      import {syncFixtureBuiltinExports} from ${JSON.stringify(new URL("./fixtures/ci-fixture-runtime.cjs", import.meta.url).href)};
      import {setTimeout as tick} from 'node:timers/promises';
      import {inspectManagedProcessGroup} from ${JSON.stringify(pathToFileURL(path.join(root, "scripts/lib/managed-child-process.mts")).href)};
      import {findVitestResourceOwner} from ${JSON.stringify(pathToFileURL(path.join(root, "scripts/lib/vitest-resource-ownership.mts")).href)};
      const directory=${JSON.stringify(directory)}, mode=${JSON.stringify(mode)};
      // Only the deliberately escaped writer has a fixture-owned namespace.
      // Other compiler failures must still retain the outer runner's claims.
      const compilerRoot=${JSON.stringify(compilerRoot)};
      const resources=mode==='uncertain output'?findVitestResourceOwner(compilerRoot):undefined;
      if(mode==='uncertain output') assert.ok(resources,'compiler custody owner must exist');
      if(resources) Object.assign(process.env,{TMPDIR:compilerRoot,TMP:compilerRoot,TEMP:compilerRoot});
      const file=name=>path.join(directory,name);
      fs.writeFileSync(file('input'),'compiler input');
      const spawn=cp.spawn;
      let compiler, compilerClose, closed=false, ready=false, finished=false, readyJoined, leafPid;
      // Node marks streams closed before delivering their deferred close events.
      const compilerJoined=()=>Boolean(compiler &&
        (compiler.exitCode!==null || compiler.signalCode!==null) &&
        [compiler.stdout,compiler.stderr].every(pipe=>!pipe || pipe.closed) &&
        inspectManagedProcessGroup(compiler,{errorPolicy:'indeterminate'})==='dead');
      cp.spawn=(bin,args,options)=>{
        if(args[0]!==${JSON.stringify(path.join(root, compilerEntry))}) return spawn(bin,args,options);
        compiler=spawn(bin,[...${JSON.stringify(fixturePreloadArgs(preload))},...args],options);
        compilerClose=new Promise(resolve=>compiler.once('close',()=>{closed=true;resolve();}));
        return compiler;
      };
      syncFixtureBuiltinExports();
      const {createVitestWorkerRun}=await import(${JSON.stringify(pathToFileURL(path.join(root, compilerModule)).href)});
      const {createVitestProcessCompletion}=await import(${JSON.stringify(pathToFileURL(path.join(root, "scripts/vitest-process-group.mts")).href)});
      const owner=createVitestWorkerRun(), generation=owner.descriptor.directory;
      const child=spawn(process.execPath,['--input-type=module','--eval',${JSON.stringify(preparationClient.replace("await requestVitestWorkerArtifacts();", 'await requestVitestWorkerArtifacts();process.send("borrower-ready");'))}],{detached:true,stdio:['ignore','ignore','pipe','ipc']});
      child.stderr.resume();
      child.on('message',message=>{if(message==='borrower-ready'){ready=true;readyJoined=compilerJoined();}});
      const completion=owner.borrow(child,createVitestProcessCompletion({child,detached:true}));
      void completion.then(()=>{finished=true;},()=>{finished=true;});
      const observe=async name=>{
        while(!fs.existsSync(file(name))) {
          if(finished) throw new Error('borrower completed before '+name);
          await tick(5);
        }
      };
      let disposal;
      try {
        if(mode==='close before ready' || mode==='cancel while compiling') {
          await observe(mode==='close before ready'?'compiled':'compiling');
          assert.equal(closed,false);assert.equal(ready,false);
          assert.equal(fs.existsSync(path.join(generation,'manifest.json')),mode==='close before ready');
          if(mode==='cancel while compiling') {
            disposal=owner.dispose();void disposal.catch(()=>{});
          } else fs.writeFileSync(file('release'),'release');
        }
        const result=await completion;
        assert.equal(compilerJoined(),true,'ready must wait for compiler termination and output closure');
        assert.equal(inspectManagedProcessGroup(compiler,{errorPolicy:'indeterminate'}),'dead');
        if(mode==='close before ready') {
          assert.equal(result.code,0);assert.equal(readyJoined,true);await owner.dispose();
        } else {
          assert.notEqual(result.code,0);
          const error=await (disposal??owner.dispose()).then(()=>{throw new Error('expected compiler failure');},error=>error);
          if(mode==='cancel while compiling') {
            assert.equal(error.code,'ABORT_ERR');
            assert.equal(fs.readFileSync(file('cancel-read'),'utf8'),'compiler input');
          } else {
            assert.equal(error.code,'EPROCESSGROUP_CLEANUP_FAILED');
            assert.equal(error.processTreeState,mode==='terminated group'?'terminated':'indeterminate');
            leafPid=Number(fs.readFileSync(file('leaf-pid'),'utf8'));
            if(mode==='uncertain output') {
              assert.equal(fs.existsSync(generation),true);
              process.kill(leafPid,0);
              assert.throws(()=>resources.assertReleased(),/Unreleased Vitest resource claim/);
              fs.writeFileSync(file('leaf-release'),'release');
              while(!fs.existsSync(file('leaf-read'))) await tick(5);
              assert.equal(fs.readFileSync(file('leaf-read'),'utf8'),'retained input');
            }
          }
        }
        assert.equal(fs.existsSync(generation),mode==='uncertain output');
        await compilerClose;
        console.log(JSON.stringify({mode,compilerPid:compiler.pid,compilerClosed:closed,compilerGroup:'dead',borrowerCode:result.code,retained:fs.existsSync(generation),leafPid}));
      } finally {
        fs.writeFileSync(file('release'),'release');
        child.kill('SIGTERM');
        await completion.catch(()=>{});
        await owner.dispose().catch(()=>{});
        await compilerClose;
        assert.equal(inspectManagedProcessGroup(child,{errorPolicy:'indeterminate'}),'dead');
        if(compiler) {
          assert.equal(closed,true);
          assert.equal(inspectManagedProcessGroup(compiler,{errorPolicy:'indeterminate'}),'dead');
        }
        if(fs.existsSync(file('leaf-pid'))) {
          leafPid=Number(fs.readFileSync(file('leaf-pid'),'utf8'));
          try {process.kill(leafPid,'SIGKILL');} catch(error) {if(error.code!=='ESRCH') throw error;}
          if(mode==='uncertain output') {
            while(inspectManagedProcessGroup({pid:leafPid,exitCode:0},{errorPolicy:'indeterminate'})!=='dead') await tick(5);
          }
        }
        fs.rmSync(generation,{recursive:true,force:true});
        console.log(JSON.stringify({mode,cleanup:'joined',generationRemoved:!fs.existsSync(generation)}));
      }
    `,
        );
        const finished = new AbortController();
        const command =
          mode === "uncertain output"
            ? runNodeScript(
                [driver],
                preparedCompiler.env(
                  testRunnerFixtureEnv({ TMPDIR: outerRoot, TMP: outerRoot, TEMP: outerRoot }),
                  "node",
                ),
                undefined,
                {
                  cwd: root,
                  signal: AbortSignal.any([signal, finished.signal]),
                  maxBuffer: 2 * 1024 * 1024,
                  requireProcessTreeExit: true,
                },
              ).then((result) => ({ ...result, code: result.status }))
            : node([driver]);
        if (mode === "uncertain output") {
          onTestFinished(async () => {
            finished.abort();
            await command;
          });
        }
        await workerArtifacts.fixtureLifetime.verifyCleanup(async () => {
          const result = await command;
          expect(result.stdout.split("\n")).toContain(
            JSON.stringify({ mode, cleanup: "joined", generationRemoved: true }),
          );
        });
        const result = await command;
        console.log(result.stdout);
        if (mode === "uncertain output") {
          expect(result.error, result.stderr + result.stdout).toMatchObject({
            code: "EPROCESSGROUP_CLEANUP_FAILED",
            processTreeState: "indeterminate",
            cause: { message: "Managed cleanup owner reported unjoined work" },
          });
          expect(result.code).toBeNull();
          expect(() => outerResources!.assertReleased()).toThrow(
            "Unreleased Vitest resource claim",
          );
        } else {
          expect(result.error, result.stderr + result.stdout).toBeUndefined();
          expect(result.code, result.stderr + result.stdout).toBe(0);
        }
      }),
  );

  it("joins complete bodies before input disposal in real Vitest", ({ workerArtifacts }) =>
    workerArtifacts.fixtureLifetime.run(async () => {
      const { node } = workerArtifacts.createFixtureCommands();
      const directory = workerArtifacts.fixtureDirectory();
      const receipt = path.join(directory, "lifetime.json");
      const faults = ["failed observation", "cancellation", "timeout"];
      const test = writeFixture(
        directory,
        "lifetime.test.ts",
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import {setTimeout as tick} from 'node:timers/promises';
        import {aroundEach,describe,it,expect} from 'vitest';
        import {createFixtureLifetime} from ${JSON.stringify(pathToFileURL(path.join(root, "test/helpers/fixture-lifetime.ts")).href)};
        import {createDeferred} from ${JSON.stringify(pathToFileURL(path.join(root, "test/helpers/promise.ts")).href)};
        import {runNodeScript} from ${JSON.stringify(pathToFileURL(path.join(root, "test/helpers/run-node-script.ts")).href)};
        import {inspectManagedProcessGroup} from ${JSON.stringify(pathToFileURL(path.join(root, "scripts/lib/managed-child-process.mts")).href)};
        describe.each(${JSON.stringify(faults)})('after %s',fault=>{
        const lifetime=createFixtureLifetime(), events=[];
        let inputRoot, pid, leafPid, commandResult, lateResult, readyObserved=false, closed=false;
        const lateMarker=${JSON.stringify(path.join(directory, "late-launch"))}+'-'+fault;
        aroundEach(async runTest=>{try {await runTest();} finally {await lifetime.cleanup();}});
        it.fails('failed body with an unfinished sibling',fault==='timeout'?{timeout:1500}:{},({signal,onTestFinished})=>lifetime.run(async()=>{
          inputRoot=lifetime.createTempDir('body-input-',${JSON.stringify(directory)});
          const input=path.join(inputRoot,'input');fs.writeFileSync(input,'still owned');
          const readyFile=path.join(inputRoot,'ready'), script=path.join(inputRoot,'child.mjs');
          const leafSource=\`
            const fs=require('node:fs');
            process.once('SIGTERM',()=>{console.log('leaf read: '+fs.readFileSync(\${JSON.stringify(input)},'utf8'));process.exit(0);});
            setTimeout(()=>process.exit(73),10000);
            process.send('ready');
          \`;
          fs.writeFileSync(script,\`
            import fs from 'node:fs';
            import {spawn} from 'node:child_process';
            const leaf=spawn(process.execPath,['--eval',\${JSON.stringify(leafSource)}],{stdio:['ignore','inherit','inherit','ipc']});
            process.once('SIGTERM',()=>process.exit(0));
            setTimeout(()=>process.exit(73),10000);
            leaf.once('message',()=>{
              const ready=\${JSON.stringify(readyFile)};
              fs.writeFileSync(ready+'.tmp',JSON.stringify({pid:process.pid,leafPid:leaf.pid}));fs.renameSync(ready+'.tmp',ready);
            });
          \`);
          const lateScript=path.join(${JSON.stringify(directory)},'late.mjs');
          fs.writeFileSync(lateScript,'import fs from "node:fs";fs.writeFileSync('+JSON.stringify(lateMarker)+',"launched");');
          const abort=new AbortController(), unwind=createDeferred();
          const commandSignal=AbortSignal.any([signal,abort.signal]);
          const options={signal:commandSignal,maxBuffer:2*1024*1024,requireProcessTreeExit:process.platform!=='win32',
            onReady(child) {child.once('close',()=>{closed=true;events.push('child-close');});},
          };
          const command=lifetime.track(runNodeScript(script,process.env,undefined,options).then(result=>{
            commandResult=result;return result;
          }));
          onTestFinished(async()=>{
            events.push('onTestFinished');abort.abort();
            try {await command;}
            finally {unwind.resolve();}
          });
          await Promise.all([
            lifetime.run(async()=>{
              try {const result=await command;if(result.error) throw result.error;} finally {
                await unwind.promise;
                events.push(fs.readFileSync(input,'utf8'));
                lateResult=await lifetime.track(runNodeScript(lateScript,process.env,undefined,options));
              }
            }),
            lifetime.run(async()=>{
              while(!fs.existsSync(readyFile)) {
                if(commandResult) throw new Error('child closed before readiness');
                await tick(5);
              }
              ({pid,leafPid}=JSON.parse(fs.readFileSync(readyFile,'utf8')));readyObserved=true;
              if(fault==='cancellation') abort.abort();
              if(fault!=='failed observation') await command;
              throw new Error('observation failed');
            }),
          ]);
        }));
        it('next fixture sees completed teardown',()=>{
          // Expected failure must not invert any cancellation or cleanup proof.
          expect(readyObserved).toBe(true);
          expect(commandResult).toMatchObject({error:{code:'ABORT_ERR'}});
          expect(lateResult.error).toBeInstanceOf(Error);
          expect(fs.existsSync(lateMarker)).toBe(false);
          expect(closed).toBe(true);
          expect(events.indexOf('child-close')).toBeLessThan(events.indexOf('still owned'));
          expect(events.indexOf('onTestFinished')).toBeLessThan(events.indexOf('still owned'));
          expect(fs.existsSync(inputRoot)).toBe(false);
          expect(()=>process.kill(pid,0)).toThrow();
          if(process.platform!=='win32') {
            expect(inspectManagedProcessGroup({pid,exitCode:0},{errorPolicy:'indeterminate'})).toBe('dead');
            expect(commandResult.stdout).toContain('leaf read: still owned');
          } else expect(()=>process.kill(leafPid,0)).toThrow();
          fs.writeFileSync(${JSON.stringify(receipt)}+'-'+fault,JSON.stringify({fault,events,closed,inputRemoved:!fs.existsSync(inputRoot)}));
        });
        });
      `,
      );
      const config = writeFixture(
        directory,
        "vitest.config.mts",
        `
        import {sharedVitestConfig as shared} from ${JSON.stringify(pathToFileURL(path.join(root, "test/vitest/vitest.shared.config.ts")).href)};
        export default {...shared,test:{...shared.test,include:[${JSON.stringify(convertPathToPattern(test))}]}};
      `,
      );
      const result = await node(["scripts/run-vitest.mjs", "run", "--config", config]);
      expect(result.code, result.stderr + result.stdout).toBe(0);
      for (const fault of faults) {
        const observed = JSON.parse(fs.readFileSync(`${receipt}-${fault}`, "utf8"));
        expect(observed).toMatchObject({ fault, closed: true, inputRemoved: true });
      }
    }));

  it("keeps standalone configured Vitest on source without a subprocess owner", ({
    workerArtifacts,
  }) =>
    workerArtifacts.fixtureLifetime.run(async () => {
      const { node } = workerArtifacts.createFixtureCommands();
      const directory = workerArtifacts.fixtureDirectory();
      const { config } = workerProbe(directory, false, "source");
      const result = await node([
        "node_modules/vitest/vitest.mjs",
        "run",
        "--config",
        config,
        "--project",
        "first",
      ]);
      expect(result.code, result.stderr + result.stdout).toBe(0);
      expect(result.stderr).not.toContain("[vitest-workers] prepared");
      const generation = JSON.parse(
        fs.readFileSync(path.join(directory, "generations.jsonl"), "utf8").trim(),
      );
      expect(fileURLToPath(generation)).toBe(
        path.join(root, "src/infra/sqlite-readonly-location.worker.ts"),
      );
    }));

  it("uses the prepared Anthropic failover hook in a fresh process without global activation", ({
    workerArtifacts,
  }) =>
    workerArtifacts.fixtureLifetime.run(async () => {
      const { node, prepareWorkers } = workerArtifacts.createFixtureCommands();
      const owner = workerArtifacts.createWorkerRun();
      try {
        const manifest = await prepareWorkers(owner);
        const directory = workerArtifacts.fixtureDirectory();
        const bundled = path.join(directory, "bundled");
        const pluginRoot = path.join(bundled, "anthropic");
        writeFixture(
          pluginRoot,
          "openclaw.plugin.json",
          fs.readFileSync(path.join(root, "extensions/anthropic/openclaw.plugin.json"), "utf8"),
        );
        writeFixture(
          pluginRoot,
          "index.mjs",
          `export {default} from ${JSON.stringify(pathToFileURL(path.join(owner.descriptor.directory, "dist/extensions/anthropic/index.js")).href)};`,
        );
        const result = await node(
          [path.join(owner.descriptor.directory, "dist/test-support/anthropic-preparation.js")],
          root,
          {
            ...testRunnerFixtureEnv(),
            OPENCLAW_BUNDLED_PLUGINS_DIR: bundled,
            OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
          },
        );
        console.log(JSON.stringify({ preparationMs: manifest.durationMs }));
        console.log(result.stdout);
        expect(result.code, result.stderr + result.stdout).toBe(0);
      } finally {
        await owner.dispose();
      }
      expect(fs.existsSync(owner.descriptor.directory)).toBe(false);
    }));

  it.for(["source", "compiled"] as const)(
    "preserves scoped and prepared provider hooks in %s TUI payloads",
    { concurrent: false },
    (mode, { workerArtifacts }) =>
      workerArtifacts.fixtureLifetime.run(async () => {
        const { node, prepareWorkers } = workerArtifacts.createFixtureCommands();
        const owner = mode === "compiled" ? workerArtifacts.createWorkerRun() : undefined;
        try {
          if (owner) {
            const manifest = await prepareWorkers(owner);
            console.log(
              JSON.stringify({ preparationMs: manifest.durationMs, identity: manifest.identity }),
            );
          }
          for (const scope of ["scoped", "prepared"] as const) {
            const directory = workerArtifacts.fixtureDirectory();
            const events = path.join(directory, "provider-events.jsonl");
            const bundled = path.join(directory, "bundled");
            const pluginRoot = path.join(bundled, "fixture-hook");
            writeFixture(
              pluginRoot,
              "openclaw.plugin.json",
              JSON.stringify({
                id: "fixture-hook",
                providers: ["fixture-provider"],
                configSchema: { type: "object", additionalProperties: false, properties: {} },
              }),
            );
            writeFixture(
              pluginRoot,
              "index.cjs",
              `
            const fs = require('node:fs');
            const record = event => fs.appendFileSync(${JSON.stringify(events)},JSON.stringify(event)+'\\n');
            record({event:'import'});
            module.exports = {id:'fixture-hook',register(api) {
              record({event:'register',mode:api.registrationMode});
              api.registerProvider({id:'fixture-provider',label:'Fixture',auth:[],
                classifyFailoverReason(context) {
                  record({event:'hook',provider:context.provider,status:context.status});
                  return 'overloaded';
                },
              });
            }};
          `,
            );
            const probe = writeFixture(
              directory,
              owner ? "provider-hook.mjs" : "provider-hook.mts",
              `
            import assert from 'node:assert/strict';
            import fs from 'node:fs';
            import {
              createEmptyPluginRegistry,getPluginRegistryState,withPluginRuntimeRegistryScope,
              clearActivePluginRegistry,setActivePluginRegistry,withPluginRuntimeGenerationScope,
              createPluginMetadataSnapshot,loadOpenClawPlugins,getPluginRuntimeLoadContext,
            } from ${JSON.stringify(
              pathToFileURL(
                owner
                  ? path.join(
                      owner.descriptor.directory,
                      "dist/test-support/provider-hook-scope.js",
                    )
                  : path.join(root, "test/scripts/provider-hook-scope.test-support.ts"),
              ).href,
            )};
            const events = ${JSON.stringify(events)};
            const observed = () => fs.existsSync(events) ? fs.readFileSync(events,'utf8').trim().split('\\n').map(line=>JSON.parse(line)) : [];
            const started = performance.now();
            const {buildEmbeddedRunPayloads} = await import(process.argv[2]);
            const {resolveProviderRuntimePluginHandle} = await import(process.argv[3]);
            const imported = performance.now();
            assert.deepEqual(observed(),[], 'importing classifier code must not materialize the provider');
            assert.equal(getPluginRegistryState()?.activeRegistry ?? null,null);
            const input = errorMessage => ({
              assistantTexts:[],sessionKey:'agent:main:fixture-hook',provider:'fixture-provider',
              lastAssistant:{role:'assistant',content:[],stopReason:'error',provider:'fixture-provider',model:'fixture-model',errorMessage},
            });
            let registry = createEmptyPluginRegistry();
            let scopedCalls = 0;
            registry.providers.push({pluginId:'fixture-hook',provider:{id:'fixture-provider',label:'Fixture',auth:[],
              classifyFailoverReason(context) {
                assert.equal(context.provider,'fixture-provider');assert.equal(context.status,403);
                scopedCalls++;return ${JSON.stringify(scope === "prepared" ? "billing" : "overloaded")};
              },
            }});
            const unprepared = buildEmbeddedRunPayloads(input('403 fixture refusal'));
            assert.deepEqual(unprepared,[{text:"⚠️ Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run \`openclaw configure\`.\\n\\nError details: fixture refusal",isError:true}], 'an unprepared error must show sign-in guidance without provider hook policy');
            assert.deepEqual(observed(),[], 'error formatting must not materialize the provider');
            let scopedPreparationRecordCount = 0;
            if (${scope === "scoped"}) {
              const scopedHook = registry.providers[0].provider.classifyFailoverReason;
              registry = loadOpenClawPlugins({config:{plugins:{allow:['fixture-hook'],entries:{'fixture-hook':{enabled:true}}}},onlyPluginIds:['fixture-hook'],activate:false});
              const loadedOwner = registry.providers.find(entry=>entry.pluginId==='fixture-hook');
              assert(loadedOwner, 'the real loader must establish the scoped provider owner');
              loadedOwner.provider.classifyFailoverReason = scopedHook;
              const preparationRecords = observed();
              assert.deepEqual(preparationRecords.map(record=>record.event),['import','register']);
              scopedPreparationRecordCount = preparationRecords.length;
            }
            const providerOwner = ${scope === "prepared" ? "resolveProviderRuntimePluginHandle({provider:'fixture-provider'}).plugin" : "undefined"};
            if (${scope === "prepared"}) {
              assert.equal(providerOwner?.id,'fixture-provider');
              assert.deepEqual(observed(),[{event:'import'},{event:'register',mode:'discovery'}]);
            }
            const callStarted = performance.now();
            const render = providerOwner => buildEmbeddedRunPayloads({...input('403 fixture refusal'),providerOwner});
            const prepare = () => resolveProviderRuntimePluginHandle({provider:'fixture-provider'}).plugin;
            const call = () => {
              const activeProviderOwner = ${scope === "scoped" ? "prepare()" : "providerOwner"};
              if (${scope === "scoped"}) {
                assert.equal(activeProviderOwner?.classifyFailoverReason,registry.providers[0].provider.classifyFailoverReason,'preparation must retain the scoped provider hook identity');
              }
              assert.deepEqual(render(),unprepared,'ownerless presentation must ignore loaded provider policy');
              return render(activeProviderOwner);
            };
            const payloads = withPluginRuntimeRegistryScope(registry,call);
            const callMs = performance.now()-callStarted;
            const records = observed().slice(scopedPreparationRecordCount);
            if (${scope === "scoped"}) {
              assert.ok(scopedCalls > 0, 'payload errors must reach the scoped provider hook');
              assert.deepEqual(records,[]);
            } else {
              assert.deepEqual(records.slice(0,2),[{event:'import'},{event:'register',mode:'discovery'}]);
              assert.ok(records.length > 2);
              for (const record of records.slice(2)) assert.deepEqual(record,{event:'hook',provider:'fixture-provider',status:403});
              assert.equal(scopedCalls,0);
            }
            assert.ok(payloads.some(payload=>payload.isError && payload.text.includes('temporarily overloaded')));
            assert.equal(getPluginRegistryState()?.activeRegistry ?? null,null,'preparation and error handling must not install a global registry');
            if (${scope === "scoped"}) {
              const loadContext = getPluginRuntimeLoadContext(registry);
              const config = loadContext?.rawConfig;
              const manifestRegistry = loadContext?.manifestRegistry;
              assert(manifestRegistry, 'the loaded registry must retain its manifest owner');
              const metadataSnapshot = createPluginMetadataSnapshot({config,manifestRegistry});
              setActivePluginRegistry(registry,'fixture-active');
              try {
                assert.deepEqual(call(),payloads,'preparation must select the active loaded provider');
                withPluginRuntimeGenerationScope({metadataSnapshot,pluginRegistry:registry},()=>{
                  assert.deepEqual(call(),payloads,'preparation must select the generation provider');
                  const callsBeforeEmptyGeneration = scopedCalls;
                  withPluginRuntimeGenerationScope({metadataSnapshot},()=>{
                    withPluginRuntimeRegistryScope(registry,()=>{
                      const absentOwner = prepare();
                      assert.equal(absentOwner,undefined,'an empty generation must fence request and active providers');
                      assert.deepEqual(render(absentOwner),unprepared);
                      assert.equal(scopedCalls,callsBeforeEmptyGeneration);
                    });
                  });
                  assert.deepEqual(call(),payloads,'the outer generation must be restored');
                });
              } finally {await clearActivePluginRegistry();}
              assert.deepEqual(render(),unprepared,'presentation outside the scope still needs an explicit owner');
              assert.deepEqual(observed().slice(scopedPreparationRecordCount),[],'loaded lookups must not reimport the fixture plugin');
            }
            console.log(JSON.stringify({pid:process.pid,mode:${JSON.stringify(mode)},scope:${JSON.stringify(scope)},importMs:imported-started,callMs,scopedCalls,records,payloads,rss:process.memoryUsage().rss}));
          `,
            );
            const url = pathToFileURL(
              owner
                ? path.join(
                    owner.descriptor.directory,
                    "dist/agents/embedded-agent-runner/run/payloads.js",
                  )
                : path.join(root, "src/agents/embedded-agent-runner/run/payloads.ts"),
            );
            const result = await node(
              (workerArgv) => [
                ...workerArgv(pathToFileURL(probe)),
                url.href,
                pathToFileURL(
                  owner
                    ? path.join(owner.descriptor.directory, "dist/plugins/provider-hook-runtime.js")
                    : path.join(root, "src/plugins/provider-hook-runtime.ts"),
                ).href,
              ],
              root,
              {
                ...testRunnerFixtureEnv(),
                OPENCLAW_BUNDLED_PLUGINS_DIR: bundled,
                OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
              },
            );
            console.log(result.stdout);
            expect(result.code, result.stderr + result.stdout).toBe(0);
          }
        } finally {
          await owner?.dispose();
        }
        if (owner) {
          expect(fs.existsSync(owner.descriptor.directory)).toBe(false);
        }
      }),
  );

  it.each([
    { args: ["run", "--", "--help"], metadata: false },
    { args: ["bench", "--run"], metadata: false },
    { args: ["list"], metadata: true },
    { args: ["--browser.headless", "run", "--version"], metadata: false },
    { args: ["--browser.headless", "--version"], metadata: true },
  ])("classifies native execution requests for $args", ({ args, metadata }) => {
    const execution = parseVitestExecutionArgs(args, parseCLI);
    expect(execution === null).toBe(metadata);
    if (!metadata) {
      expect(execution?.filter).toEqual(parseCLI(["vitest", ...args]).filter);
    }
  });

  it("shares one file build across independent invocations, projects, and Promise config factories", ({
    workerArtifacts,
  }) =>
    workerArtifacts.fixtureLifetime.run(async () => {
      const { node } = workerArtifacts.createFixtureCommands();
      const launches = [
        { configForm: "separate", thp: undefined },
        { configForm: "equals", thp: "1" },
      ];
      const observed = await Promise.all(
        launches.map(({ configForm, thp }) =>
          workerArtifacts.fixtureLifetime.run(async () => {
            const directory = workerArtifacts.fixtureDirectory();
            const { config } = writeWorkerProbe(
              directory,
              `
import fs from 'node:fs';
import {Worker} from 'node:worker_threads';
import {it,expect,vi} from 'vitest';
import {createPublicSessionCardRenderer} from ${JSON.stringify(pathToFileURL(path.join(root, "src/gateway/control-ui-public-session-card.ts")).href)};
vi.mock('node:worker_threads',async(importOriginal)=>{
  const actual=await importOriginal();
  return {...actual,Worker:vi.fn(function(...args){return new actual.Worker(...args);})};
});
it('renders through the compiled worker before exporting dependencies',async()=>{
  const renderer=createPublicSessionCardRenderer();
  try {
    const png=await renderer.render({title:'Compiler dependency proof',messageCount:1,host:'example.invalid'});
    expect(png.length).toBeGreaterThan(100);
    expect(png.subarray(0,8).toString('hex')).toBe('89504e470d0a1a0a');
    const workerUrl=vi.mocked(Worker).mock.calls.map(([url])=>String(url)).find(url=>url.endsWith('/dist/gateway/control-ui-public-session-card.worker.js'));
    expect(workerUrl).toBeDefined();
    fs.appendFileSync(${JSON.stringify(path.join(directory, "generations.jsonl"))},JSON.stringify(workerUrl)+'\\n');
  } finally { await renderer.dispose(); }
});
`,
              "",
              true,
            );
            const observationDirectory = path.join(directory, "observations");
            fs.mkdirSync(observationDirectory);
            const launcher = writeFixture(
              directory,
              "observed-child.mts",
              `import {createVitestWorkerRun} from ${JSON.stringify(pathToFileURL(path.join(root, "scripts/lib/vitest-worker-run.mts")).href)};
import {resolveSharedVitestCompilerEnv} from ${JSON.stringify(pathToFileURL(path.join(root, "scripts/lib/vitest-process-env.mts")).href)};
import {runVitestShutdownCommand} from ${JSON.stringify(pathToFileURL(path.join(root, "test/helpers/vitest-shutdown-command.ts")).href)};
const ownerEnv = resolveSharedVitestCompilerEnv([process.env]);
delete ownerEnv.OPENCLAW_VITEST_OBSERVATION_DIR;
const owner = createVitestWorkerRun(Object.freeze(ownerEnv));
try {
  const result = await runVitestShutdownCommand({
    workerRun: owner, env: { ...process.env, NODE_OPTIONS: ${JSON.stringify(process.env.NODE_OPTIONS)} },
    args: [${JSON.stringify(path.join(root, "scripts/run-vitest.mjs"))}, ...process.argv.slice(2)],
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
} finally { await owner.dispose(); }`,
            );
            const budgetReceipt = path.join(directory, "compiler-budget.json");
            const preload = writeFixture(
              directory,
              "compiler-budget.mjs",
              `import fs from "node:fs";
if (process.argv[1]?.endsWith("vitest-worker-compiler.mts")) {
  fs.writeFileSync(${JSON.stringify(budgetReceipt)}, JSON.stringify([
    process.env.RAYON_NUM_THREADS, process.env.TOKIO_WORKER_THREADS, process.env.MIMALLOC_ALLOW_THP,
  ]));
}`,
            );
            const result = await node(
              [
                launcher,
                "run",
                ...(configForm === "separate" ? ["--config", config] : [`--config=${config}`]),
                "--configLoader",
                "runner",
                "--experimental.recordDependencies",
                "--reporter=default",
                `--reporter=${path.join(root, "scripts/lib/vitest-resource-reporter.mts")}`,
                "--",
                path.join(directory, "child.test.ts"),
              ],
              root,
              {
                ...testRunnerFixtureEnv(),
                OPENCLAW_VITEST_MAX_WORKERS: "2",
                OPENCLAW_VITEST_OBSERVATION_DIR: observationDirectory,
                MIMALLOC_ALLOW_THP: thp,
                RAYON_NUM_THREADS: "",
                TOKIO_WORKER_THREADS: "",
                NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(preload).href}`,
              },
            );
            expect(result.code, result.stderr + result.stdout).toBe(0);
            expect(JSON.parse(fs.readFileSync(budgetReceipt, "utf8"))).toEqual([
              "2",
              "2",
              thp ?? (process.platform === "linux" ? "0" : null),
            ]);
            expect(result.stderr.match(/\[vitest-workers\] prepared/g)).toHaveLength(1);
            const generations = fs
              .readFileSync(path.join(directory, "generations.jsonl"), "utf8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as string);
            expect(generations).toHaveLength(2);
            expect(new Set(generations).size).toBe(1);
            expect(fs.existsSync(new URL(generations[0]!))).toBe(false);
            const exported = JSON.parse(
              fs.readFileSync(path.join(observationDirectory, "observations.json"), "utf8"),
            );
            const captured = decodeTestObservations(exported.observations);
            const sourceInputs = expect.arrayContaining([
              "src/infra/runtime-process-entrypoints.ts",
              "src/gateway/control-ui-public-session-card.worker.ts",
              "src/gateway/control-ui-public-session-card-render.ts",
              "src/gateway/assets/session-card/Lato-Regular.ttf",
              "src/gateway/assets/session-card/Lato-Bold.ttf",
              "src/gateway/assets/session-card/InstrumentSerif-Regular.ttf",
              "src/gateway/assets/session-card/IBMPlexMono-Regular.ttf",
            ]);
            expect(captured.invocations.flatMap((invocation) => invocation.files)).toEqual([
              expect.objectContaining({
                complete: true,
                outcome: "passed",
                cases: { passed: 1, failed: 0, skipped: 0, pending: 0 },
                dependencies: sourceInputs,
              }),
              expect.objectContaining({
                complete: true,
                outcome: "passed",
                cases: { passed: 1, failed: 0, skipped: 0, pending: 0 },
                dependencies: sourceInputs,
              }),
            ]);
            for (const invocation of captured.invocations) {
              for (const row of invocation.files) {
                expect(row.dependencyReason).toBeUndefined();
                for (const dependency of row.dependencies ?? []) {
                  expect(dependency).not.toMatch(/^\.artifacts\/vitest-workers\//u);
                }
              }
            }
            return generations[0]!;
          }),
        ),
      );
      expect(new Set(observed).size).toBe(2);
      expect(preparedCompiler.readCompiles().filter(({ kind }) => kind === "full")).toHaveLength(1);
    }));

  it(
    "shares a completed generation between real borrower processes until both finish",
    { concurrent: false },
    ({ workerArtifacts }) =>
      workerArtifacts.fixtureLifetime.run(async () => {
        const { startBorrower } = workerArtifacts.createFixtureCommands();
        const directory = workerArtifacts.fixtureDirectory();
        const { config } = workerProbe(directory, true);
        const owner = workerArtifacts.createWorkerRun();
        const preparationLog = vi.spyOn(console, "error");
        let generation: string | undefined;
        const handles = ["first", "second"].map((project) =>
          startBorrower(owner, ["run", "--config", config, "--project", project]),
        );
        const results = handles.map((handle) => handle.result);
        let secondFinished = false;
        void results[1]!.then(() => {
          secondFinished = true;
        });
        try {
          const first = await results[0]!;
          expect(first.code, first.stderr + first.stdout).toBe(0);
          expect(secondFinished).toBe(false);
          const generations = fs
            .readFileSync(path.join(directory, "generations.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as string);
          expect(new Set(generations).size).toBe(1);
          generation = generations[0]!;
          expect(fs.existsSync(new URL(generation))).toBe(true);
          const declaration = path.join(root, "src/infra/runtime-process-entrypoints.ts");
          const buildDirectory = path.dirname(
            path.dirname(path.dirname(fileURLToPath(generation))),
          );
          expect(
            resolveVitestWorkerDeclaration(declaration.replaceAll("/", "\\"), buildDirectory),
          ).toBe(resolveVitestWorkerDeclaration(declaration, buildDirectory));
        } finally {
          fs.writeFileSync(path.join(directory, "release"), "finish");
          try {
            const completed = await Promise.all(results);
            expect(
              preparationLog.mock.calls.filter(([line]) =>
                String(line).startsWith("[vitest-workers] prepared"),
              ),
            ).toHaveLength(1);
            for (const result of completed) {
              expect(result.code, result.stderr + result.stdout).toBe(0);
              expect(result.stderr).not.toContain("[vitest-workers] prepared");
            }
          } finally {
            preparationLog.mockRestore();
            await owner.dispose();
          }
        }
        expect(fs.existsSync(new URL(generation!))).toBe(false);
      }),
  );

  it.for(["infra/sqlite-readonly-location.worker.js", "tui/tui.js"])(
    "refuses missing %s in the real consumer without rebuilding",
    (missingEntry, { workerArtifacts }) =>
      workerArtifacts.fixtureLifetime.run(async () => {
        const { startBorrower } = workerArtifacts.createFixtureCommands();
        const directory = workerArtifacts.fixtureDirectory();
        const { config } = workerBorrowingProbe(directory);
        const owner = workerArtifacts.createWorkerRun();
        let generation: string | undefined;
        try {
          const first = await startBorrower(owner, [
            "run",
            "--config",
            config,
            "--project",
            "first",
          ]).result;
          expect(first.code, first.stderr + first.stdout).toBe(0);
          generation = JSON.parse(
            fs.readFileSync(path.join(directory, "generations.jsonl"), "utf8").trim(),
          );
          fs.rmSync(path.join(owner.descriptor.directory, "dist", missingEntry));
          const refused = await startBorrower(owner, [
            "run",
            "--config",
            config,
            "--project",
            "second",
          ]).result;
          expect(refused.code).not.toBe(0);
          expect(refused.stderr).toContain("ENOENT");
          expect(refused.stderr).not.toContain("FAILED (exit");
          expect(
            fs.readFileSync(path.join(directory, "generations.jsonl"), "utf8").trim().split("\n"),
          ).toHaveLength(1);
          await expect(owner.dispose()).rejects.toThrow("ENOENT");
        } finally {
          await owner.dispose().catch(() => {});
        }
        expect(fs.existsSync(new URL(generation!))).toBe(false);
      }),
  );

  it.for(["cancel", "owner disconnect"])(
    "joins actual borrowers after %s before deleting artifacts",
    (action, { workerArtifacts, signal }) =>
      workerArtifacts.fixtureLifetime.run(async () => {
        const { startBorrower } = workerArtifacts.createFixtureCommands();
        const directory = workerArtifacts.fixtureDirectory();
        const { config } = heldWorkerBorrowingProbe(directory);
        const owner = workerArtifacts.createWorkerRun();
        const disconnect = writeFixture(
          directory,
          "disconnect.mjs",
          `
        const disconnect = message => {if(message==='fixture-disconnect') {
          process.off('message',disconnect);process.disconnect();
        }};
        process.on('message',disconnect);
      `,
        );
        const handle = startBorrower(
          owner,
          ["run", "--config", config, "--project", "second"],
          action === "owner disconnect" ? fixturePreloadArgs(disconnect) : [],
        );
        try {
          const observed = path.join(directory, "generations.jsonl");
          await withinTest(
            fixtureFileBeforeSettlement(receipts, observed, handle.completion),
            signal,
          );
          const generation = JSON.parse(fs.readFileSync(observed, "utf8").trim());
          expect(fs.existsSync(new URL(generation))).toBe(true);
          if (action === "cancel") {
            handle.child.kill("SIGTERM");
          } else {
            handle.child.send("fixture-disconnect");
          }
          const result = await withinTest(handle.result, signal);
          expect(result.code).not.toBe(0);
          if (action === "owner disconnect") {
            expect(result.stderr).toContain("owner disconnected");
            expect(result.stderr).not.toContain("FAILED (exit");
          }
          await owner.dispose();
          expect(fs.existsSync(new URL(generation))).toBe(false);
        } finally {
          await owner.dispose();
        }
      }),
  );

  it.runIf(process.platform !== "win32")(
    "retains artifacts after an uncertain join and waits for the surviving borrower",
    ({ workerArtifacts, signal }) =>
      workerArtifacts.fixtureLifetime.run(async () => {
        const { observeChild } = workerArtifacts.createFixtureCommands();
        const directory = workerArtifacts.fixtureDirectory();
        const owner = workerArtifacts.createWorkerRun();
        const generation = owner.descriptor.directory;
        const artifact = path.join(generation, "dist/infra/runtime-process-entrypoints.js");
        const clientScript = writeFixture(
          directory,
          "client.mjs",
          `
      import fs from 'node:fs';
      import {requestVitestWorkerArtifacts} from ${JSON.stringify(pathToFileURL(path.join(root, artifactsModule)).href)};
      await requestVitestWorkerArtifacts();
      process.on('message', command => {if(command === 'finish') {
        fs.accessSync(${JSON.stringify(artifact)});
        fs.writeFileSync(process.argv[2]+'.read','read');
        process.disconnect();
      }});
      process.channel.ref();
      process.send('fixture-ready');
    `,
        );
        const clients = ["first", "second"].map((name) => {
          const ready = path.join(directory, name);
          const child = spawn(process.execPath, [clientScript, ready], {
            env: testRunnerFixtureEnv(),
            detached: true,
            stdio: ["ignore", "pipe", "pipe", "ipc"],
          });
          const readySignal = createDeferred();
          child.on("message", (message: unknown) => {
            if (message === "fixture-ready") {
              readySignal.resolve();
            }
          });
          const closed = new Promise<void>((resolve) => {
            child.once("close", () => resolve());
          });
          const completion = observeChild(
            child,
            owner.borrow(
              child,
              createVitestProcessCompletion({
                child,
                detached: true,
                ...(name === "first"
                  ? {
                      kill: () => {
                        throw new Error("injected process-group join failure");
                      },
                    }
                  : {}),
              }),
            ),
          );
          return { child, ready, readySignal: readySignal.promise, closed, completion };
        });
        try {
          await withinTest(
            Promise.all(
              clients.map((client) =>
                awaitGateBeforeSettlement(
                  client.readySignal,
                  client.completion,
                  `Child exited before writing ${client.ready}`,
                ),
              ),
            ),
            signal,
          );
          clients[0]!.child.send("finish");
          await expect(withinTest(clients[0]!.completion, signal)).rejects.toThrow(
            "injected process-group join failure",
          );
          let disposed = false;
          const disposal = owner.dispose().finally(() => {
            disposed = true;
          });
          void disposal.catch(() => {});
          expect(disposed).toBe(false);
          expect(clients[1]!.child.exitCode).toBeNull();
          clients[1]!.child.send("finish");
          await withinTest(clients[1]!.completion, signal);
          expect(fs.readFileSync(clients[1]!.ready + ".read", "utf8")).toBe("read");
          await expect(withinTest(disposal, signal)).rejects.toThrow(
            "injected process-group join failure",
          );
          expect(fs.existsSync(artifact)).toBe(true);
        } finally {
          for (const { child } of clients) {
            child.kill("SIGTERM");
          }
          await Promise.all(clients.map((client) => client.closed));
          await owner.dispose().catch(() => {});
          fs.rmSync(generation, { recursive: true, force: true });
        }
      }),
  );

  it("ends verification failure with a failed trailer", ({ workerArtifacts }) =>
    workerArtifacts.fixtureLifetime.run(async () => {
      const { node } = workerArtifacts.createFixtureCommands();
      const directory = workerArtifacts.fixtureDirectory();
      const { config } = workerBorrowingProbe(directory);
      const reporter = writeFixture(
        directory,
        "tamper-reporter.mjs",
        `
      import fs from 'node:fs';
      export default class {
        onTestRunEnd() {
          const generation=JSON.parse(fs.readFileSync(${JSON.stringify(path.join(directory, "generations.jsonl"))},'utf8').trim().split('\\n')[0]);
          fs.appendFileSync(new URL('../tui/tui.js',generation),'\\n// altered output\\n');
        }
      }
    `,
      );
      const result = await node([
        "scripts/run-vitest.mjs",
        "run",
        "--config",
        config,
        "--reporter=default",
        `--reporter=${reporter}`,
      ]);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("Compiled subprocess artifact changed");
      expect(result.stderr).not.toContain("[test] passed");
      expect(result.stderr.match(/^\[.*\] FAILED \(exit \d+\)$/gmu)).toEqual([
        "[test] FAILED (exit 2)",
      ]);
      expect(result.stderr.trim().split("\n").at(-1)).toBe("[test] FAILED (exit 2)");
    }));

  it("does not build for config imports, pure shards, or metadata collection", ({
    workerArtifacts,
  }) =>
    workerArtifacts.fixtureLifetime.run(async () => {
      const { node, startBorrower } = workerArtifacts.createFixtureCommands();
      const directory = workerArtifacts.fixtureDirectory();
      const test = writeFixture(
        directory,
        "tiny.test.ts",
        "import {it,expect} from 'vitest'; it('tiny',()=>expect(2+2).toBe(4));",
      );
      const config = writeFixture(
        directory,
        "vitest.config.mts",
        `
      import {sharedVitestConfig as shared} from ${JSON.stringify(pathToFileURL(path.join(root, "test/vitest/vitest.shared.config.ts")).href)};
      export default Promise.resolve({plugins:shared.plugins,test:{environment:shared.test.environment,include:[${JSON.stringify(convertPathToPattern(test))}]}});
    `,
      );
      const imported = await node([
        "--import",
        pathToFileURL(path.join(root, "scripts/tsx.mjs")).href,
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(pathToFileURL(config).href)});`,
      ]);
      expect(
        imported.error === undefined,
        JSON.stringify({
          errors: [
            imported.error,
            imported.error instanceof Error ? imported.error.cause : undefined,
          ]
            .filter((error) => error !== undefined)
            .map((error) =>
              error instanceof Error
                ? {
                    name: error.name.slice(0, 128),
                    message: error.message.slice(0, 2_048),
                    code:
                      "code" in error && typeof error.code === "string"
                        ? error.code.slice(0, 128)
                        : undefined,
                  }
                : {
                    type: typeof error,
                    message: typeof error === "string" ? error.slice(0, 2_048) : undefined,
                  },
            ),
          stdout: imported.stdout.slice(-4_096),
          stderr: imported.stderr.slice(-4_096),
        }),
      ).toBe(true);
      expect(imported.code, imported.stderr).toBe(0);
      expect(imported.stderr).not.toContain("[vitest-workers] prepared");
      for (const args of [
        ["run", "--config", config],
        ["list", "--config", config],
      ]) {
        const result = await node(["scripts/run-vitest.mjs", ...args]);
        expect(result.code, result.stderr).toBe(0);
        expect(result.stderr).not.toContain("[vitest-workers] prepared");
      }
      const owner = workerArtifacts.createWorkerRun();
      const generation = owner.descriptor.directory;
      try {
        const results = await Promise.all(
          [0, 1].map(() => startBorrower(owner, ["run", "--config", config]).result),
        );
        for (const result of results) {
          expect(result.code, result.stderr + result.stdout).toBe(0);
          expect(stripVitestAnsi(result.stdout)).toMatch(/Tests\s+1 passed/);
        }
        expect(fs.existsSync(path.join(generation, "manifest.json"))).toBe(false);
      } finally {
        await owner.dispose();
      }
    }));

  it("keeps watch launches on live source across dependency edits", ({
    workerArtifacts,
    onTestFinished,
    signal,
  }) =>
    workerArtifacts.fixtureLifetime.run(async () => {
      const directory = workerArtifacts.fixtureDirectory();
      const observed = path.join(directory, "watch-result.txt");
      const watchReady = path.join(directory, "watch-ready");
      const dependency = writeFixture(
        directory,
        "value.ts",
        'export const value: string = "first"; console.log(value);',
      );
      const test = writeFixture(
        directory,
        "watch.test.ts",
        `
      ${fixtureReceiptClientSource(receipts.endpoint)}
      import {execFileSync} from 'node:child_process';
      import fs from 'node:fs';
      import {it,expect} from 'vitest';
      import {value} from './value.ts';
      import {runtimeProcessEntrypoints} from ${JSON.stringify(path.join(root, "src/infra/runtime-process-entrypoints.ts"))};
      import {tuiPtyRuntimeEntrypoints} from ${JSON.stringify(path.join(root, "src/tui/tui-pty-runtime-test-support.ts"))};
      import {resolveRuntimeWorkerUrl} from ${JSON.stringify(path.join(root, "src/infra/runtime-worker-url.ts"))};
      it('uses live source',()=>{
        expect(resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.sqliteReadOnly).pathname).toMatch(/\\.ts$/);
        for (const entry of Object.values(tuiPtyRuntimeEntrypoints)) expect(resolveRuntimeWorkerUrl(entry).pathname).toMatch(/\\.ts$/);
        const actual=execFileSync(process.execPath,['--import','tsx',${JSON.stringify(dependency)}],{encoding:'utf8'}).trim();
        expect(actual).toBe(value);
        fs.writeFileSync(${JSON.stringify(observed)},actual);
        sendReceipt(${JSON.stringify(observed)},actual);
      });
    `,
      );
      const reporter = writeFixture(
        directory,
        "watch-reporter.mjs",
        `${fixtureReceiptClientSource(receipts.endpoint)}
import fs from 'node:fs';
export default class {
  onWatcherStart() {
    fs.writeFileSync(${JSON.stringify(watchReady)}, 'ready');
    sendReceipt(${JSON.stringify(watchReady)}, 'written');
  }
}`,
      );
      const config = writeFixture(
        directory,
        "vitest.config.mts",
        `
      import {sharedVitestConfig as shared} from ${JSON.stringify(pathToFileURL(path.join(root, "test/vitest/vitest.shared.config.ts")).href)};
      // This fixture tests live-source reruns independently of native filesystem notifications.
      export default {root:${JSON.stringify(directory)},plugins:shared.plugins,server:{watch:{usePolling:true}},test:{environment:shared.test.environment,include:[${JSON.stringify(convertPathToPattern(test))}],pool:'forks',maxWorkers:1,reporters:['default',${JSON.stringify(reporter)}]}};
    `,
      );
      const env = testRunnerFixtureEnv();
      const handle = spawnWatchedVitestProcess({
        pnpmArgs: ["exec", "node", "node_modules/vitest/vitest.mjs", "--watch", "--config", config],
        spawnParams: resolveVitestSpawnParams(env),
        env,
      });
      let output = "";
      handle.child.stdout?.on("data", (chunk) => {
        output += String(chunk);
      });
      handle.child.stderr?.on("data", (chunk) => {
        output += String(chunk);
      });
      onTestFinished(async () => {
        handle.child.kill("SIGTERM");
        await handle.completion;
      });
      try {
        await withinTest(
          Promise.all([
            fixtureFileBeforeSettlement(receipts, observed, handle.completion, "first"),
            fixtureFileBeforeSettlement(receipts, watchReady, handle.completion),
          ]),
          signal,
        );
        const rerun = fixtureFileBeforeSettlement(receipts, observed, handle.completion, "second");
        fs.writeFileSync(dependency, 'export const value: string = "second"; console.log(value);');
        await withinTest(rerun, signal);
        expect(output).not.toContain("[vitest-workers] prepared");
      } catch (error) {
        console.error(output);
        throw error;
      } finally {
        handle.child.kill("SIGTERM");
        await handle.completion;
      }
    }));

  it("builds changed source despite valid stale dist and fails visibly on build errors", ({
    workerArtifacts,
    signal,
  }) =>
    workerArtifacts.fixtureLifetime.run(async () => {
      const { node, prepareWorkers } = workerArtifacts.createFixtureCommands();
      const fixture = workerArtifacts.fixtureDirectory();
      const initial = workerArtifacts.createWorkerRun();
      const initialDirectory = initial.descriptor.directory;
      try {
        const manifest = await prepareWorkers(initial);
        expect(Object.keys(manifest.inputs)).toEqual(
          expect.arrayContaining([
            path.join(root, "src/plugins/runtime-retention-entrypoint.test-support.ts"),
            path.join(root, "src/plugins/runtime.retention.test-support.ts"),
          ]),
        );
        expect(fs.existsSync(path.join(initialDirectory, "dist/native"))).toBe(false);
        expect(Object.keys(manifest.outputs).some((name) => name.endsWith(".node"))).toBe(false);
        const subagentRuntime = await node(
          [
            "--input-type=module",
            "--eval",
            `
            import assert from 'node:assert/strict';
            const runtime = await import(${JSON.stringify(pathToFileURL(path.join(initialDirectory, "dist/subagent-registry.runtime.js")).href)});
            assert.equal(typeof runtime.ensureContextEnginesInitialized, 'function');
            assert.equal(typeof runtime.resolveContextEngine, 'function');
            `,
          ],
          fixture,
        );
        expect(subagentRuntime.code, subagentRuntime.stderr + subagentRuntime.stdout).toBe(0);
        const cli = await node(
          [path.join(initialDirectory, "dist/entry.js"), "--version"],
          fixture,
          {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            WINDIR: process.env.WINDIR,
            HOME: fixture,
            USERPROFILE: fixture,
            TMPDIR: fixture,
            TMP: fixture,
            TEMP: fixture,
            OPENCLAW_NO_RESPAWN: "1",
          },
        );
        expect(cli.code, cli.stderr + cli.stdout).toBe(0);
        expect(cli.stdout).toContain(
          `OpenClaw ${JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version}`,
        );
        const launcher = path.join(initialDirectory, "node-host-launcher.mjs");
        const capturedLauncher = fs.readFileSync(launcher);
        try {
          fs.appendFileSync(launcher, "\n// altered after capture\n");
          await expect(verifyVitestWorkerArtifacts(initialDirectory)).rejects.toThrow(
            "Compiled subprocess artifact changed: ../node-host-launcher.mjs",
          );
        } finally {
          fs.writeFileSync(launcher, capturedLauncher);
        }
        const policy = await node(
          [
            "--input-type=module",
            "--eval",
            `import assert from 'node:assert/strict';
             import fs from 'node:fs';
             import path from 'node:path';
             import {createRequire} from 'node:module';
             import {pathToFileURL} from 'node:url';
             import {configureFsSafeNative,getFsSafeNativeConfig} from '@openclaw/fs-safe/config';
             assert.equal(getFsSafeNativeConfig().mode,'auto');
             await import(pathToFileURL(process.argv[1]));
             assert.equal(getFsSafeNativeConfig().mode,'auto');
             const {root} = await import(pathToFileURL(process.argv[2]));
             const loadedNative = () => Object.keys(createRequire(import.meta.url).cache)
               .filter(file => file.endsWith('fs-safe-native.node'));
             const directory = path.join(process.cwd(),'config-proof');
             fs.mkdirSync(directory);
             configureFsSafeNative({mode:'off'});
             const scoped = await root(directory);
             await scoped.write('fallback.txt','shared fallback config');
             assert.equal(fs.readFileSync(path.join(directory,'fallback.txt'),'utf8'),'shared fallback config');
             assert.equal(loadedNative().length,0);
             configureFsSafeNative({mode:'require'});
             await scoped.write('native.txt','shared native config');
             assert.equal(fs.readFileSync(path.join(directory,'native.txt'),'utf8'),'shared native config');
             assert.equal(loadedNative().length,1);`,
            path.join(initialDirectory, "dist/infra/sqlite-snapshot-source.js"),
            path.join(initialDirectory, "dist/plugin-sdk/file-access-runtime.js"),
          ],
          fixture,
          {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            WINDIR: process.env.WINDIR,
            HOME: fixture,
            USERPROFILE: fixture,
            TMPDIR: fixture,
            TMP: fixture,
            TEMP: fixture,
          },
        );
        expect(policy.code, policy.stderr + policy.stdout).toBe(0);
        const directories = new Map<string, Promise<string | undefined>>();
        const copyInput = async (filename: string) => {
          const target = path.join(fixture, path.relative(root, filename));
          const parent = path.dirname(target);
          let created = directories.get(parent);
          if (!created) {
            created = fs.promises.mkdir(parent, { recursive: true });
            directories.set(parent, created);
          }
          await created;
          await fs.promises.copyFile(filename, target, fs.constants.COPYFILE_FICLONE);
          const dependencies = path.join(path.dirname(filename), "node_modules");
          if (path.basename(filename) === "package.json" && fs.existsSync(dependencies)) {
            fs.symlinkSync(
              fs.realpathSync(dependencies),
              path.join(path.dirname(target), "node_modules"),
              process.platform === "win32" ? "junction" : "dir",
            );
          }
        };
        const inputs = Object.keys(manifest.inputs).filter(
          (file) => manifest.inputs[file] !== null,
        );
        for (let offset = 0; offset < inputs.length; offset += 32) {
          const completed = await Promise.allSettled(
            inputs.slice(offset, offset + 32).map(copyInput),
          );
          const failed = completed.find((result) => result.status === "rejected");
          if (failed) {
            throw failed.reason;
          }
        }
        const staleWorkerPath = "infra/sqlite-readonly-location.worker.js";
        const staleWorker = path.join(fixture, "dist", staleWorkerPath);
        fs.cpSync(path.join(initialDirectory, "dist/infra"), path.dirname(staleWorker), {
          recursive: true,
        });
        writeFixture(
          fixture,
          "scripts/lib/vitest-worker-build-entries.mts",
          `export const vitestWorkerBuildEntries = {
            "infra/sqlite-readonly-location.worker": "src/infra/sqlite-readonly-location.worker.ts",
            "infra/sqlite-snapshot-source": "src/infra/sqlite-snapshot-source.ts",
          };
          export const preservedModuleBuildSources = ["src/infra/runtime-process-entrypoints.ts"];
          export const preservedModuleBuildAssets = [];
          `,
        );
        const declarations = "scripts/lib/vitest-worker-declarations.mts";
        fs.renameSync(
          path.join(fixture, declarations),
          path.join(fixture, "scripts/lib/vitest-worker-declarations.original.mts"),
        );
        writeFixture(
          fixture,
          declarations,
          `export * from "./vitest-worker-declarations.original.mts";
          export const vitestWorkerDeclarationEntries = {
            "infra/runtime-process-entrypoints": "src/infra/runtime-process-entrypoints.ts",
            "plugins/runtime-retention-entrypoint.test-support": "src/plugins/runtime-retention-entrypoint.test-support.ts",
            "tui/tui-pty-runtime-test-support": "src/tui/tui-pty-runtime-test-support.ts",
          };
          `,
        );
        const databasePath = path.join(fixture, "probe.sqlite");
        const database = new DatabaseSync(databasePath);
        database.exec("CREATE TABLE probe(value TEXT); INSERT INTO probe VALUES ('native work');");
        database.close();
        const childArgs = ["--openclaw-sqlite-readonly-child", "async", databasePath];
        const stale = await node([staleWorker, ...childArgs]);
        expect(stale.code, stale.stderr).toBe(0);
        fs.rmSync(path.dirname(JSON.parse(stale.stdout).location), { recursive: true });

        const dependency = path.join(fixture, "src/infra/sqlite-runtime-version.ts");
        const privatePackage = "packages/private-worker-fixture";
        writeFixture(
          fixture,
          `${privatePackage}/package.json`,
          JSON.stringify({
            name: "@openclaw/private-worker-fixture",
            private: true,
            type: "module",
            dependencies: { "worker-private-version": "1.0.0" },
          }),
        );
        writeFixture(
          fixture,
          `${privatePackage}/src/index.ts`,
          'export { fixtureMajor } from "worker-private-version";',
        );
        writeFixture(
          fixture,
          `${privatePackage}/node_modules/worker-private-version/package.json`,
          JSON.stringify({
            name: "worker-private-version",
            version: "1.0.0",
            type: "module",
            main: "index.js",
          }),
        );
        writeFixture(
          fixture,
          `${privatePackage}/node_modules/worker-private-version/index.js`,
          "export const fixtureMajor = 99;",
        );
        fs.writeFileSync(
          dependency,
          `import { fixtureMajor } from "../../${privatePackage}/src/index.js";\n` +
            'import { isSqliteWalResetSafeVersion as isSafeVersion } from "../../node-sqlite.mjs";\n' +
            "export function isSqliteWalResetSafeVersion(value: string) { return fixtureMajor === 3 && isSafeVersion(value); }\n",
        );
        const compilerUrl = pathToFileURL(path.join(fixture, compilerModule)).href;
        const client = `
          import {requestVitestWorkerArtifacts} from ${JSON.stringify(pathToFileURL(path.join(fixture, artifactsModule)).href)};
          try {await requestVitestWorkerArtifacts();}
          catch(error) {console.error('owner refused:',error);process.exitCode=1;}
          finally {process.disconnect();}
        `;
        const generationReady = path.join(fixture, "fresh-generation-ready");
        const buildScript = `
        import fs from 'node:fs';
        import {spawn} from 'node:child_process';
        ${fixtureReceiptClientSource(receipts.endpoint)}
        import {createVitestWorkerRun} from ${JSON.stringify(compilerUrl)};
        import {createVitestProcessCompletion} from ${JSON.stringify(pathToFileURL(path.join(root, "scripts/vitest-process-group.mts")).href)};
        import {runWithFailedTrailer} from ${JSON.stringify(pathToFileURL(path.join(root, "scripts/lib/failed-trailer.mts")).href)};
        await runWithFailedTrailer('test',async()=>{
          const owner=createVitestWorkerRun();
          const child=spawn(process.execPath,['--input-type=module','--eval',${JSON.stringify(client)}],{stdio:['ignore','ignore','inherit','ipc']});
          try {
            const result=await owner.borrow(child,createVitestProcessCompletion({child,detached:false}));
            if(result.code !== 0) throw new Error('preparation failed');
            if (process.argv[1] === 'hold-generation') {
              fs.writeFileSync(${JSON.stringify(generationReady)}, owner.descriptor.directory);
              sendReceipt(${JSON.stringify(generationReady)}, 'written');
              await awaitRelease(${JSON.stringify(generationReady)}, 'finish');
            }
          } finally {await owner.dispose();}
        });
      `;
        const changedSource = fs.readFileSync(dependency, "utf8");
        const build = node(["--input-type=module", "-e", buildScript, "hold-generation"], fixture);
        let buildResult: Awaited<typeof build>;
        try {
          await withinTest(fixtureFileBeforeSettlement(receipts, generationReady, build), signal);
          const directory = fs.readFileSync(generationReady, "utf8");
          const freshWorker = path.join(directory, "dist/infra/sqlite-readonly-location.worker.js");
          const fresh = await node([freshWorker, ...childArgs]);
          expect(fresh.code).toBe(1);
          expect(JSON.parse(fresh.stdout)).toMatchObject({
            ok: false,
            message: expect.stringContaining("unsafe"),
          });
          fs.appendFileSync(dependency, "\n// changed after preparation\n");
          await expect(verifyVitestWorkerArtifacts(directory)).rejects.toThrow(
            "Source changed during compiled subprocess invocation",
          );
          fs.writeFileSync(dependency, changedSource);
          for (const input of [
            "node-host-launcher.mjs",
            "src/tui/tui-pty-runtime-test-support.ts",
            "src/plugins/runtime-retention-entrypoint.test-support.ts",
            "scripts/lib/managed-windows-job-entrypoint.mts",
            "scripts/lib/managed-windows-job.mts",
          ]) {
            const filename = path.join(fixture, input);
            const original = fs.readFileSync(filename, "utf8");
            try {
              fs.appendFileSync(filename, "\n// source changed after preparation\n");
              await expect(verifyVitestWorkerArtifacts(directory)).rejects.toThrow(
                `Source changed during compiled subprocess invocation: ${filename}`,
              );
            } finally {
              fs.writeFileSync(filename, original);
            }
          }
          const parent = path.join(fixture, ".artifacts/vitest-workers");
          const before = fs.readdirSync(parent).toSorted();
          writeFixture(fixture, "dist/source-input.js", changedSource);
          for (const [source, error] of [
            ["this is not valid TypeScript !", "Build failed"],
            ["export * from '../../dist/source-input.js';", "tried to read dist"],
          ]) {
            fs.writeFileSync(dependency, source!);
            const failed = await node(["--input-type=module", "-e", buildScript], fixture);
            expect(failed.code).not.toBe(0);
            expect(failed.stderr).toContain("owner refused:");
            expect(failed.stderr).toContain(error!);
            expect(failed.stderr.match(/^\[.*\] FAILED \(exit \d+\)$/gmu)).toEqual([
              "[test] FAILED (exit 1)",
            ]);
            expect(failed.stderr.trim().split("\n").at(-1)).toBe("[test] FAILED (exit 1)");
            expect(fs.readdirSync(parent).toSorted()).toEqual(before);
          }
        } finally {
          fs.writeFileSync(dependency, changedSource);
          receipts.release(generationReady, "finish");
          buildResult = await build;
        }
        expect(buildResult.code, buildResult.stderr).toBe(0);
      } finally {
        await initial.dispose();
      }
    }));
});
