import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "tsdown";
import { afterEach, expect, it } from "vitest";
import { createWorkerDeployChunking } from "../../scripts/lib/worker-deploy-chunks.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const execute = promisify(execFile);

it("loads startup dependencies together while keeping optional worker imports deferred", async () => {
  const root = tempDirs.make("worker-chunks-");
  const source = path.join(root, "src/worker");
  const output = path.join(root, "dist");
  await mkdir(source, { recursive: true });
  const names = Array.from({ length: 10 }, (_, index) => `shared${index}`);
  for (const name of names) {
    await writeFile(
      path.join(source, `${name}.ts`),
      `export const value = ${JSON.stringify(name)};
       ${name === "shared0" ? "export const nested = () => import('./shared1.ts');" : ""}`,
    );
  }
  const commandNames = names.map((name) => `command-${name}`);
  for (const name of commandNames) {
    await writeFile(
      path.join(source, `${name}.ts`),
      `export const value = ${JSON.stringify(name)};`,
    );
  }
  await writeFile(
    path.join(source, "worker-command.runtime.ts"),
    `
    ${commandNames.map((name, i) => `import {value as value${i}} from './${name}.ts';`).join("\n")}
    globalThis.commandLoaded = true;
    export const values = [${commandNames.map((_, i) => `value${i}`).join(",")}];
  `,
  );
  await writeFile(
    path.join(source, "worker-deploy-entry.ts"),
    `
    ${names.map((name) => `import {value as ${name}} from './${name}.ts';`).join("\n")}
    export const boot = [${names.join(",")}];
    export const command = () => import('./worker-command.runtime.ts');
    export const turn = () => import('./embedded-agent.runtime.ts');
    export const optional = () => import('./optional.ts');
  `,
  );
  await writeFile(path.join(source, "turn-only.ts"), 'export const value = "turn-only-sentinel";');
  await writeFile(
    path.join(source, "embedded-agent.runtime.ts"),
    `
    import { value } from './turn-only.ts';
    export const commandValues = () => Promise.all([
      ${commandNames.map((name) => `import('./${name}.ts').then(m => m.value)`).join(",")}
    ]);
    export const expectedOnly = value;
    export const only = () => import('./turn-only.ts').then(m => m.value);
    globalThis.turnLoaded = true;
    export const values = async () => {
      await (await import('./shared0.ts')).nested();
      return Promise.all([
      ${names.map((name) => `import('./${name}.ts').then(m => m.value)`).join(",")}
    ]);
    };
  `,
  );
  await writeFile(
    path.join(source, "optional.ts"),
    `
    globalThis.optionalLoaded = true;
    export const value = 42;
  `,
  );
  const chunking = createWorkerDeployChunking();
  const { bundles } = await build({
    config: false,
    entry: { worker: path.join(source, "worker-deploy-entry.ts") },
    outDir: output,
    dts: false,
    platform: "node",
    logLevel: "warn",
    inputOptions: {
      preserveEntrySignatures: "allow-extension",
      onLog(_level, log) {
        expect(log.code).not.toBe("INEFFECTIVE_DYNAMIC_IMPORT");
      },
    },
    plugins: [chunking.plugin],
    outputOptions: { codeSplitting: chunking.codeSplitting, strictExecutionOrder: true },
    outExtensions: () => ({ js: ".mjs" }),
  });
  for (const bundle of bundles) {
    await bundle[Symbol.asyncDispose]();
  }
  const { stdout } = await execute(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import { registerHooks } from 'node:module';
    let loads = 0;
    let turnFileLoads = 0;
    registerHooks({ load(url, context, next) {
      if(url.endsWith('.mjs')) loads++;
      const result = next(url, context);
      const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source ?? []).toString('utf8');
      if(source.includes('turn-only-sentinel')) turnFileLoads++;
      return result;
    } });
    const worker = await import(${JSON.stringify(pathToFileURL(path.join(output, "worker.mjs")).href)});
    const boot = worker.boot;
    const commandDeferred = globalThis.commandLoaded === undefined;
    const beforeCommand = loads;
    const command = await worker.command();
    const commandLoads = loads - beforeCommand;
    const turnDeferred = globalThis.turnLoaded === undefined;
    const turnFileDeferred = turnFileLoads === 0;
    const turn = await worker.turn();
    const values = await turn.values();
    const commandValues = await turn.commandValues();
    const only = await turn.only();
    const startupLoads = loads - commandLoads;
    const deferred = globalThis.optionalLoaded === undefined;
    const optional = (await worker.optional()).value;
    console.log(JSON.stringify({boot, values, commandValues, commandDeferred, commandLoads, startupLoads, turnDeferred, turnFileDeferred, only, deferred, optional}));
  `,
  ]);
  expect(JSON.parse(stdout)).toEqual({
    boot: names,
    commandValues: commandNames,
    commandDeferred: true,
    commandLoads: 2,
    values: names,
    // Adding static/dynamic dependencies must not add one startup load per file.
    startupLoads: 6,
    turnDeferred: true,
    turnFileDeferred: true,
    only: "turn-only-sentinel",
    deferred: true,
    optional: 42,
  });
});
