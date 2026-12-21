import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { build } from "tsdown";
import { expect, it } from "vitest";
import { createRuntimeFacadePlugin } from "../../scripts/lib/runtime-facades.mts";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

it("folds only complete lazy namespaces and preserves shared live bindings", async () => {
  const cwd = createTempDir("openclaw-runtime-facade-");
  const sources = {
    "package.json": '{"type":"module"}',
    "entry.ts": `await Promise.resolve();
   export const load=()=>import('./counter.js');
   export const runtime=()=>import('./stable.runtime.js');
   export const subset=()=>import('./subset.js');`,
    "sdk.ts": `export {value as current} from './counter.js'; export {hidden} from './owner.js'; export {stable} from './stable.runtime.js';`,
    "counter.ts": `globalThis.loaded = true; export let value=0; export function increment(){value++}`,
    "stable.runtime.ts": `export const stable=1;`,
    "subset.ts": `export {visible} from './owner.js';`,
    "owner.ts": `export const hidden=1,visible=2;`,
  };
  for (const [name, source] of Object.entries(sources)) {
    fs.writeFileSync(path.join(cwd, name), source);
  }
  await build({
    config: false,
    cwd,
    entry: { entry: "entry.ts", "plugin-sdk/sdk": "sdk.ts" },
    target: "node22",
    dts: false,
    logLevel: "silent",
    outExtensions: () => ({ js: ".js" }),
    fixedExtension: false,
    minify: { codegen: true, compress: false, mangle: { toplevel: false, keepNames: true } },
    outputOptions: { chunkFileNames: "[name]-[hash].mjs" },
    plugins: [createRuntimeFacadePlugin()],
  });
  const files = fs.readdirSync(path.join(cwd, "dist"));
  expect(files.filter((name) => name.startsWith("counter-"))).toHaveLength(1);
  expect(files.filter((name) => name.startsWith("stable.runtime-"))).toHaveLength(2);
  const result = execFileSync(
    resolveTestNodeExecPath(),
    [
      "--input-type=module",
      "-e",
      `
 import {load,runtime,subset} from './dist/entry.js';
 const cold=!globalThis.loaded;
 const counter=await load();
 const sdk=await import('./dist/plugin-sdk/sdk.js');
 counter.increment();
 console.log(JSON.stringify([cold,counter===await load(),Object.keys(counter),sdk.current,await runtime(),await subset()]));`,
    ],
    { cwd, encoding: "utf8", timeout: 30000 },
  );
  expect(JSON.parse(result)).toEqual([
    true,
    true,
    ["increment", "value"],
    1,
    { stable: 1 },
    { visible: 2 },
  ]);
});
