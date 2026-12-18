import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const roots = useAutoCleanupTempDirTracker(afterEach);

it("loads the selected filesystem with both historical compiler and replay callers", () => {
  const root = roots.make("boundary-measure-revision-");
  const snapshot = path.join(root, "snapshot");
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  for (const file of [
    "scripts/perf/extension-boundary-compile-measure.mts",
    "scripts/lib/repo-root.mjs",
  ]) {
    write(path.join(root, file), fs.readFileSync(file, "utf8"));
  }
  write(path.join(root, "package.json"), '{"type":"module"}');
  write(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");
  write(
    path.join(root, "scripts/lib/native-declaration-filesystem.mts"),
    'throw new Error("CURRENT_FILESYSTEM");\n',
  );
  write(
    path.join(snapshot, "scripts/lib/native-declaration-filesystem.mts"),
    'throw new Error("SELECTED_FILESYSTEM");\n',
  );
  for (const caller of ["native-declaration-emitter", "extension-boundary-inputs"]) {
    write(
      path.join(snapshot, `scripts/lib/${caller}.mts`),
      'import "./native-declaration-filesystem.mts";\nthrow new Error("CALLER_LOADED");\n',
    );
    write(path.join(root, `scripts/lib/${caller}.mts`), "export {};\n");
  }
  const compiler = 'import "./lib/native-declaration-emitter.mts";\n';
  write(path.join(snapshot, "scripts/compile-extension-boundary.mts"), compiler);
  write(path.join(root, "scripts/compile-extension-boundary.mts"), compiler);
  write(
    path.join(root, "scripts/prepare-extension-package-boundary-artifacts.mts"),
    'import "./lib/extension-boundary-inputs.mts";\n',
  );
  write(path.join(root, ".artifacts/extension-package-boundary/plugin-sdk.json"), "{}\n");
  const run = (mode: string) =>
    spawnSync(
      resolveTestNodeExecPath(),
      [
        path.join(root, "scripts/perf/extension-boundary-compile-measure.mts"),
        pathToFileURL(snapshot).href,
        mode,
      ],
      { cwd: root, encoding: "utf8", timeout: 10_000 },
    );
  for (const mode of ["tsconfig.json", "--warm"]) {
    const result = run(mode);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Error: SELECTED_FILESYSTEM");
  }
  fs.unlinkSync(path.join(snapshot, "scripts/lib/native-declaration-filesystem.mts"));
  const incomplete = run("--warm");
  expect(incomplete.status).toBe(1);
  expect(incomplete.stderr).toContain("ENOENT");
});
