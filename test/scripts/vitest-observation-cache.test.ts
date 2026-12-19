import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  clonePersistentCacheSlots,
  pruneFsModuleCache,
} from "../../scripts/ci-run-node-test-shard.mts";
import { createVitestCacheSlots } from "../../scripts/lib/vitest-cache-slots.mts";
import { projectWorkspaceEntries } from "../../src/gateway/worker-environments/workspace-path-exclusions.js";
import { createNodeEvalArgs } from "../../src/test-utils/node-process.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);
const owner = new URL("../../scripts/lib/vitest-cache-slots.mts", import.meta.url).href;
const vitest = pathToFileURL(createRequire(import.meta.url).resolve("vitest/node")).href;

function nativeRecord(directory: string) {
  return path.join(directory, "vitest", "fixture", "dependencies.json");
}

function writeNativeRecord(directory: string, value: string) {
  fs.mkdirSync(path.dirname(nativeRecord(directory)), { recursive: true });
  fs.writeFileSync(nativeRecord(directory), value);
}

function workspace(prefix: string) {
  const root = fs.realpathSync(temporary.make(prefix));
  fs.writeFileSync(
    path.join(root, "package.json"),
    '{"private":true,"type":"module","workspaces":[]}',
  );
  fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");
  return root;
}

function fixture() {
  const root = workspace("vitest-observation-cache-");
  const env: NodeJS.ProcessEnv = {
    CI: "1",
    OPENCLAW_VITEST_OBSERVATION_DIR: path.join(root, "capture"),
  };
  return {
    config: "test/vitest/vitest.unit-fast.config.ts",
    cwd: root,
    env,
    watchMode: false,
    cacheAssignment: {
      kind: "scheduler" as const,
      root: path.join(root, "cache", "vitest-cache-1"),
    },
  };
}

function visitInAnotherProcess(spec: ReturnType<typeof fixture>, joined = true) {
  const result = spawnSync(
    process.execPath,
    createNodeEvalArgs(`
import { createVitestCacheSlots } from ${JSON.stringify(owner)};
await createVitestCacheSlots()(${JSON.stringify(spec)}, async ({ env }) => {
  process.stdout.write(JSON.stringify(env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR ?? null));
  return { groupJoined: ${JSON.stringify(joined)} };
});
`),
    { cwd: spec.cwd, encoding: "utf8", timeout: 15_000 },
  );
  expect(result.status, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`).toBe(0);
  const directory = JSON.parse(result.stdout) as string | null;
  if (directory) {
    expect(directory.startsWith(spec.cwd + path.sep)).toBe(true);
  }
  return directory;
}

it.skipIf(process.platform === "win32")(
  "isolates a concurrent command and refreshes native records only after the owner joins",
  async () => {
    const spec = fixture();
    spec.cacheAssignment.root = path.relative(spec.cwd, spec.cacheAssignment.root);
    const persistentRoot = path.dirname(path.resolve(spec.cwd, spec.cacheAssignment.root));
    fs.mkdirSync(path.join(persistentRoot, "vitest-cache-0"), { recursive: true });
    let directory = "";
    await createVitestCacheSlots(process.platform, spec.cwd)(spec, async ({ env }) => {
      directory = env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR!;
      expect(directory).toBeTruthy();
      expect(path.isAbsolute(directory)).toBe(true);
      expect(directory.startsWith(spec.cwd + path.sep)).toBe(true);
      const relative = path.relative(spec.cwd, directory).split(path.sep).join("/");
      expect(
        projectWorkspaceEntries(
          [
            { path: `${relative}/vitest/fixture/dependencies.json`, type: "file" },
            { path: `${relative}.lock`, type: "file" },
          ],
          () => false,
        ),
      ).toEqual([]);
      expect(env.OPENCLAW_VITEST_OBSERVATION_DIR).toBe(spec.env.OPENCLAW_VITEST_OBSERVATION_DIR);
      writeNativeRecord(directory, "previous native record");
      const transformDirectory = path.resolve(spec.cwd, env.OPENCLAW_VITEST_FS_MODULE_CACHE_PATH!);
      fs.mkdirSync(transformDirectory, { recursive: true });
      fs.writeFileSync(path.join(transformDirectory, "old-transform"), "old");
      expect(pruneFsModuleCache(persistentRoot, 0).removedFiles).toBeGreaterThan(0);
      expect(clonePersistentCacheSlots(persistentRoot, 2, "node")).toBe(1);
      expect(
        visitInAnotherProcess({
          ...spec,
          env: { ...spec.env, OPENCLAW_VITEST_OBSERVATION_CACHE_DIR: directory },
        }),
      ).toBeNull();
      expect(fs.readFileSync(nativeRecord(directory), "utf8")).toBe("previous native record");
      return { groupJoined: true };
    });
    expect(fs.existsSync(nativeRecord(directory))).toBe(false);
    expect(visitInAnotherProcess(spec)).toBe(directory);
    expect(fs.existsSync(nativeRecord(directory))).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "protects active records from overlapping pruning and removes joined captures",
  () => {
    const root = workspace("vitest-observation-maintenance-");
    const pruner = new URL("../../scripts/ci-run-node-test-shard.mts", import.meta.url).href;
    const result = spawnSync(
      process.execPath,
      createNodeEvalArgs(
        `
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createVitestCacheSlots } from ${JSON.stringify(owner)};
import { pruneFsModuleCache } from ${JSON.stringify(pruner)};
fs.mkdirSync(".cache");
let directory;
await createVitestCacheSlots()({
  config: "test/vitest/vitest.unit-fast.config.ts", watchMode: false,
  env: { CI: "1", OPENCLAW_VITEST_OBSERVATION_DIR: path.resolve("capture") },
  cacheAssignment: { kind: "scheduler", root: path.resolve(".cache/transforms") },
}, async ({ env }) => {
  directory = env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR;
  fs.mkdirSync(path.join(directory, "vitest", "fixture"), { recursive: true });
  fs.writeFileSync(path.join(directory, "vitest", "fixture", "dependencies.json"), "active record");
  fs.writeFileSync(path.join(directory, "optimizer-state"), "retained");
  fs.writeFileSync(".cache/old-transform", "old");
  fs.symlinkSync(path.resolve(".cache"), "cache-alias", "dir");
  assert.equal(pruneFsModuleCache(path.resolve("cache-alias"), 0).removedFiles, 1);
  assert.equal(fs.readFileSync(path.join(directory, "vitest", "fixture", "dependencies.json"), "utf8"), "active record");
  assert.ok(fs.existsSync(directory + ".lock"));
  return { groupJoined: true };
});
assert.ok(!fs.existsSync(path.join(directory, "vitest", "fixture", "dependencies.json")), "joined capture must remove native records");
assert.equal(fs.readFileSync(path.join(directory, "optimizer-state"), "utf8"), "retained");
assert.ok(!fs.existsSync(directory + ".lock"));
fs.rmSync(path.dirname(directory), { recursive: true });
fs.mkdirSync("prunable-cache");
fs.writeFileSync("prunable-cache/old-transform", "old");
fs.symlinkSync(path.resolve("prunable-cache"), path.dirname(directory), "dir");
assert.equal(pruneFsModuleCache(path.resolve("prunable-cache"), 0).removedFiles, 1);
`,
        { imports: [new URL("../../scripts/tsx.mjs", import.meta.url).href] },
      ),
      { cwd: root, encoding: "utf8", timeout: 15_000 },
    );
    expect(result.status, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`).toBe(0);
  },
);

it.skipIf(process.platform === "win32").each(["root", "config", "parent", "project", "record"])(
  "leaves a linked %s cache path untouched and uses isolated capture",
  async (position) => {
    const spec = fixture();
    const outside = path.join(spec.cwd, "storage");
    const record = path.join(outside, "project", "dependencies.json");
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, "unowned record");
    const env: NodeJS.ProcessEnv = { CI: "1" };
    await createVitestCacheSlots(process.platform, spec.cwd)({ ...spec, env }, async (assigned) => {
      const directory = assigned.env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR!;
      fs.mkdirSync(directory, { recursive: true });
      if (position === "root") {
        fs.renameSync(path.join(spec.cwd, ".cache"), path.join(spec.cwd, "original-cache"));
        fs.symlinkSync(outside, path.join(spec.cwd, ".cache"), "dir");
      } else if (position === "config") {
        fs.rmdirSync(directory);
        fs.symlinkSync(outside, directory, "dir");
      } else if (position === "parent") {
        fs.symlinkSync(outside, path.join(directory, "vitest"), "dir");
      } else if (position === "project") {
        fs.mkdirSync(path.join(directory, "vitest"));
        fs.symlinkSync(path.dirname(record), path.join(directory, "vitest", "project"), "dir");
      } else {
        fs.mkdirSync(path.join(directory, "vitest", "project"), { recursive: true });
        fs.symlinkSync(record, path.join(directory, "vitest", "project", "dependencies.json"));
      }
      return { groupJoined: true };
    });
    if (position === "root" || position === "config") {
      const entries = fs.readdirSync(outside);
      expect(
        projectWorkspaceEntries(
          [{ path: "storage/project/dependencies.json", type: "file" }],
          () => false,
        ),
      ).toHaveLength(1);
      expect(fs.readdirSync(outside)).toEqual(entries);
    }
    expect(visitInAnotherProcess({ ...spec, env })).toBeNull();
    const result = await createVitestCacheSlots(process.platform, spec.cwd)(
      spec,
      async (assigned) => ({
        groupJoined: true,
        directory: assigned.env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR,
      }),
    );
    expect(result.directory).toBeUndefined();
    expect(fs.readdirSync(outside)).toEqual(["project"]);
    expect(fs.readFileSync(record, "utf8")).toBe("unowned record");
  },
);

it.each(["windows", "watch", "caller", "disabled", "native-records", "local"])(
  "discards inherited capture ownership when using %s isolation",
  async (mode) => {
    const spec = fixture();
    const env: NodeJS.ProcessEnv = {
      ...spec.env,
      OPENCLAW_VITEST_OBSERVATION_CACHE_DIR: "/unowned-capture",
    };
    if (mode === "native-records") {
      delete env.OPENCLAW_VITEST_OBSERVATION_DIR;
    }
    if (mode === "local") {
      delete env.CI;
    }
    const result = await createVitestCacheSlots(
      mode === "windows" ? "win32" : process.platform,
      spec.cwd,
    )(
      {
        ...spec,
        env,
        watchMode: mode === "watch",
        fsModuleCache: mode === "disabled" ? false : undefined,
        recordDependencies: mode === "native-records",
        cacheAssignment: mode === "caller" ? undefined : spec.cacheAssignment,
      },
      async (assigned) => ({
        groupJoined: true,
        directory: assigned.env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR,
      }),
    );
    expect(result.directory).toBeUndefined();
    expect(env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR).toBe("/unowned-capture");
  },
);

it.skipIf(process.platform === "win32")(
  "retains exclusion after an owner exits with unjoined work",
  () => {
    const spec = fixture();
    const directory = visitInAnotherProcess(spec, false);
    expect(directory).toBeTruthy();
    writeNativeRecord(directory!, "unjoined native record");
    expect(visitInAnotherProcess(spec)).toBeNull();
    expect(fs.readFileSync(nativeRecord(directory!), "utf8")).toBe("unjoined native record");
  },
);

it.skipIf(process.platform === "win32")(
  "seeds normal transforms and replaces native records for each capture",
  () => {
    const spec = fixture();
    const root = spec.cwd;
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module","workspaces":[]}');
    fs.mkdirSync(path.join(root, "node_modules"));
    for (const name of ["seed", "first", "second"]) {
      fs.writeFileSync(
        path.join(root, `${name}.test.js`),
        `test("${name}", () => expect(1).toBe(1));`,
      );
    }
    const result = spawnSync(
      process.execPath,
      createNodeEvalArgs(`
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createVitest } from ${JSON.stringify(vitest)};
import { createVitestCacheSlots } from ${JSON.stringify(owner)};
let cacheDirectory;
for (const name of ["seed", "first", "second"]) {
  await createVitestCacheSlots()({ ...${JSON.stringify(spec)}, env: name === "seed" ? { CI: "1" } : ${JSON.stringify(spec.env)} }, async ({ env }) => {
    assert.ok(env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR, "capture must retain its owned directory");
    cacheDirectory ??= env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR;
    assert.equal(env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR, cacheDirectory);
    const context = await createVitest("test", {
      root: ${JSON.stringify(root)}, config: false, watch: false, globals: true,
      pool: "threads", maxWorkers: 1, experimental: { recordDependencies: name !== "seed" },
      fsModuleCache: true, fsModuleCachePath: env.OPENCLAW_VITEST_FS_MODULE_CACHE_PATH,
    }, { cacheDir: env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR });
    try {
      await context.start([name + ".test.js"]);
      if (name !== "seed") {
        const native = JSON.parse(fs.readFileSync(path.join(context.vite.config.cacheDir, "dependencies.json"), "utf8"));
        const files = Object.values(native.projects).flatMap(project => Object.keys(project.files));
        assert.deepEqual(files, [name + ".test.js"], "native records must describe only the current capture");
      }
    } finally {
      await context.close();
    }
    return { groupJoined: true };
  });
}
`),
      { cwd: spec.cwd, encoding: "utf8", timeout: 20_000 },
    );
    expect(result.status, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`).toBe(0);
  },
);

it.skipIf(process.platform !== "linux")(
  "rejects benchmark output inside either cache before writing or resetting it",
  () => {
    const script = "scripts/perf/ci-observation-cache-measure.py";
    const declaration = "scripts/lib/ci-test-observation-paths.mts";
    const key = createHash("sha256").update("test/vitest/vitest.unit-fast.config.ts").digest("hex");
    for (const [directory, linked] of [
      ["node_modules/.vite", false],
      [`.cache/vitest/observations/${key}`, false],
      ["node_modules/.vite", true],
      [`.cache/vitest/observations/${key}`, true],
    ] as const) {
      const root = workspace("vitest-benchmark-output-");
      for (const file of [script, declaration]) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.copyFileSync(new URL(`../../${file}`, import.meta.url), path.join(root, file));
      }
      if (linked) {
        fs.mkdirSync(path.join(root, "storage"));
        fs.symlinkSync(path.join(root, "storage"), path.join(root, directory.split("/")[0]!));
      }
      const cache = path.join(root, directory);
      fs.mkdirSync(cache, { recursive: true });
      fs.writeFileSync(path.join(cache, "retained"), "existing cache");
      const output = path.join(cache, "proof");
      const result = spawnSync(
        "python3",
        [script, "--node", process.execPath, "--isolated-workspace", "--output", output],
        { cwd: root, encoding: "utf8", timeout: 15_000 },
      );
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain("Output must be outside the Vite cache reset directories");
      expect(fs.existsSync(output)).toBe(false);
      expect(fs.readFileSync(path.join(cache, "retained"), "utf8")).toBe("existing cache");
    }
  },
);
