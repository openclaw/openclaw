import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createSync } from "tar/raw";
import { afterEach, expect, it } from "vitest";
import { comparePluginSdkRuntimeExports as compare } from "../../scripts/report-plugin-sdk-runtime-exports.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const runtime = "./plugin-sdk/example-runtime";
const target = { default: "./dist/plugin-sdk/example-runtime.js" };

function packed(source?: string, entry: Record<string, string> | null = target) {
  const root = tempDirs.make("sdk-runtime-exports-");
  const pkg = path.join(root, "package");
  mkdirSync(path.join(pkg, "dist/plugin-sdk"), { recursive: true });
  const exports = {
    "./plugin-sdk/typed": {
      types: "./dist/plugin-sdk/typed.d.ts",
      default: "./dist/plugin-sdk/typed.js",
    },
    ...(entry ? { [runtime]: entry } : {}),
  };
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "openclaw", exports }));
  if (source !== undefined) {
    writeFileSync(path.join(pkg, target.default), source);
  }
  const file = path.join(root, "package.tgz");
  createSync({ cwd: root, file, gzip: true }, ["package"]);
  return file;
}

it("reports removed JavaScript names without executing modules or counting typed paths", async () => {
  const before = packed(
    'throw Error("must not run"); export { old as previous } from "./chunk.js"; export const kept = 1; export default 2;',
  );
  const after = packed("export const kept = 2;", {
    ...target,
    types: "./dist/plugin-sdk/now-typed.d.ts",
  });
  expect(await compare(before, after)).toEqual({
    checkedSubpaths: 1,
    checkedNames: 3,
    removed: [{ subpath: runtime, missingSubpath: false, names: ["default", "previous"] }],
  });
});

it("distinguishes a removed subpath from an incomplete archive", async () => {
  const before = packed('export * as helpers from "./chunk.js";');
  expect((await compare(before, packed(undefined, null))).removed).toEqual([
    { subpath: runtime, missingSubpath: true, names: ["helpers"] },
  ]);
  await expect(compare(before, packed())).rejects.toThrow("Missing packed JavaScript target");
  await expect(compare(before, packed('export * from "./chunk.js";'))).rejects.toThrow("wildcard");
});
