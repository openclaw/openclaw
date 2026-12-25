import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { spawnNodeEvalSync } from "../test-utils/node-process.js";
import { pluginProcessRuntimeEntrypoints } from "./process-runtime.test-support.js";

const temp = useAutoCleanupTempDirTracker(afterEach);

it("starts the declared standalone browser compiler and reuses it until disposal", () => {
  const owner = resolveRuntimeWorkerUrl(pluginProcessRuntimeEntrypoints.browserCompiler);
  const result = spawnNodeEvalSync(
    `
    import { channel } from "node:diagnostics_channel";
    globalThis.__openclawStandaloneRootUrl = "file:///runtime/";
    globalThis.__openclawStandaloneIsEmbeddedModule = file => file.endsWith("runtime-compiler-host.js") || file.endsWith("runtime-compiler-host.ts");
    const { createPluginBrowserCompiler } = await import(${JSON.stringify(owner.href)});
    const launches = [];
    channel("child_process").subscribe(({process: child}) => launches.push(child));
    const compiler = createPluginBrowserCompiler();
    try {
      const imports = await compiler.imports("import './chunk.js'");
      const invalid = await compiler.imports("export const =");
      console.log(JSON.stringify({ launches: launches.map(child => child.spawnargs), paths: imports.map(item => item.path), invalid }));
    } finally {
      await compiler[Symbol.asyncDispose]();
    }
  `,
    { timeout: 10_000, env: { ...process.env, NODE_OPTIONS: "" } },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    launches: [expect.arrayContaining([expect.stringMatching(/runtime-compiler-host\.[jt]s$/u)])],
    paths: ["./chunk.js"],
    invalid: [],
  });
});

it("reaps the source compiler before disposing its worker or reporting clean completion", () => {
  const directory = temp.make("plugin-compiler-exit-");
  fs.writeFileSync(path.join(directory, "entry.mts"), "export const value: number = 42;");
  const owner = resolveRuntimeWorkerUrl(pluginProcessRuntimeEntrypoints.sourceBuild).href;
  const captureOwner = resolveRuntimeWorkerUrl(
    pluginProcessRuntimeEntrypoints.snapshotPreparation,
  ).href;
  const lifecycle = resolveRuntimeWorkerUrl(pluginProcessRuntimeEntrypoints.nativeLifecycle).href;
  const fsGuard = resolveRuntimeWorkerUrl(pluginProcessRuntimeEntrypoints.mainThreadFsGuard).href;
  const browserOwner = resolveRuntimeWorkerUrl(
    pluginProcessRuntimeEntrypoints.browserCompiler,
  ).href;
  const compile = `
    const { buildPluginTypeScriptSource } = await import(${JSON.stringify(owner)});
    const { preparePluginGenerationArtifact } = await import(${JSON.stringify(captureOwner)});
    const { closeDefaultRetainedNativeWorkerSource } = await import(${JSON.stringify(lifecycle)});
    const { createRequire } = await import('node:module');
    const { observeMainThreadFs } = await import(${JSON.stringify(fsGuard)});
    const {artifact: sourceCapture} = await preparePluginGenerationArtifact({
      rootDir: ${JSON.stringify(directory)}, source: ${JSON.stringify(path.join(directory, "entry.mts"))},
    });
    const source = sourceCapture.resolve(${JSON.stringify(path.join(directory, "entry.mts"))});
    await (await import('node:fs/promises')).unlink(source);
    const guard = observeMainThreadFs();
    const build = buildPluginTypeScriptSource(sourceCapture.rootDir, sourceCapture.executionAlias, sourceCapture.sourceText);
    const output = build.resolve(source, 'native', 'module');
    if (createRequire(output)(output).value !== 42) throw new Error('Wrong source output');
    await build.dispose();
    guard[Symbol.dispose]();
    await sourceCapture.disposeAsync();
    await closeDefaultRetainedNativeWorkerSource();
    const mutations = guard.stacks().filter(({api, opensForWrite}) => opensForWrite || /^(?:mkdtemp|mkdir|writeFile|rename|unlink|rm|copyFile|symlink|link)Sync$/.test(api));
    if (mutations.length) throw new Error('Source build mutated filesystem: ' + JSON.stringify(mutations));
  `;
  const result = spawnNodeEvalSync(
    `
    import { Worker } from 'node:worker_threads';
    import { execFileSync } from 'node:child_process';
    import { once } from 'node:events';
    ${compile}
    const {createPluginBrowserCompiler}=await import(${JSON.stringify(browserOwner)});
    let host;
    const channel=(await import('node:diagnostics_channel')).channel('child_process');
    const capture=({process:child})=>{host=child;}; channel.subscribe(capture);
    const browser=createPluginBrowserCompiler();
    if((await browser.imports("import './chunk.js'")).length!==1) throw new Error('Missing browser import');
    channel.unsubscribe(capture);
    const services=process.platform==='win32'?[]:execFileSync('ps',['-axo','pid=,ppid='],{encoding:'utf8'})
      .trim().split('\\n').map(line=>line.trim().split(/\\s+/).map(Number)).filter(([,parent])=>parent===host.pid).map(([pid])=>pid);
    if((await browser.imports('export const =')).length) throw new Error('Invalid source produced imports');
    await browser[Symbol.asyncDispose]();
    if(services.length && execFileSync('ps',['-axo','pid='],{encoding:'utf8'}).trim().split(/\\s+/).map(Number).some(pid=>services.includes(pid)))
      throw new Error('Browser compiler service survived host disposal');
    const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(
      ${JSON.stringify(compile)} + "const {parentPort}=await import('node:worker_threads'); parentPort.postMessage('closed');"
    )));
    await once(worker, 'message');
    await worker.terminate();
    if (process.platform !== 'win32') {
      const children = execFileSync('ps', ['-axo', 'ppid=,comm='], {encoding: 'utf8'})
        .split('\\n').filter(line => {
          const [parent, ...command] = line.trim().split(/\\s+/);
          return Number(parent) === process.pid && !command.join(' ').endsWith('ps');
        });
      if (children.length) throw new Error('Compiler children survived disposal: ' + children.join('; '));
    }
    console.log('completed cleanly');
  `,
    { timeout: 10_000, env: { ...process.env, NODE_OPTIONS: "" } },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("completed cleanly");
});
