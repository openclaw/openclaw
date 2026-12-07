import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "tsdown";
import { afterEach, expect, it } from "vitest";
import { createWorkerDeployCodeSplitting } from "../../scripts/lib/worker-deploy-chunks.mts";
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
  await writeFile(
    path.join(source, "worker-deploy-entry.ts"),
    `
    ${names.map((name) => `import {value as ${name}} from './${name}.ts';`).join("\n")}
    export const boot = [${names.join(",")}];
    export const turn = () => import('./embedded-agent.runtime.ts');
    export const optional = () => import('./optional.ts');
  `,
  );
  await writeFile(
    path.join(source, "embedded-agent.runtime.ts"),
    `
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
    outputOptions: { codeSplitting: createWorkerDeployCodeSplitting(), strictExecutionOrder: true },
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
    registerHooks({ load(url, context, next) { if(url.endsWith('.mjs')) loads++; return next(url, context); } });
    const worker = await import(${JSON.stringify(pathToFileURL(path.join(output, "worker.mjs")).href)});
    const boot = worker.boot;
    const turnDeferred = globalThis.turnLoaded === undefined;
    const values = await (await worker.turn()).values();
    const startupLoads = loads;
    const deferred = globalThis.optionalLoaded === undefined;
    const optional = (await worker.optional()).value;
    console.log(JSON.stringify({boot, values, startupLoads, turnDeferred, deferred, optional}));
  `,
  ]);
  expect(JSON.parse(stdout)).toEqual({
    boot: names,
    values: names,
    // Adding static/dynamic dependencies must not add one startup load per file.
    startupLoads: 5,
    turnDeferred: true,
    deferred: true,
    optional: 42,
  });
});
