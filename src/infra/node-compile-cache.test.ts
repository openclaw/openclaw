import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expectDefined } from "@openclaw/normalization-core";
import { build } from "esbuild";
import { afterEach, expect, it } from "vitest";
import { resolveOpenClawCompileCacheDirectory } from "../../node-compile-cache.mjs";
import { collectPackageRootModules } from "../../scripts/lib/package-root-modules.mts";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { listDirectoryTreeStrict } from "./directory-walk.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const MiB = 1024 * 1024;
const run = promisify(execFile);
const helperUrl = new URL("../../node-compile-cache.mjs", import.meta.url);
const modulePath = fileURLToPath(helperUrl);
const evalModule = (script: string, env: NodeJS.ProcessEnv = {}) =>
  run(process.execPath, ["--input-type=module", "--eval", script], { env });

async function fileTree(files: Record<string, string> = {}) {
  const root = tempDirs.make("openclaw-cache-");
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents);
  }
  return root;
}

async function cacheFixture() {
  const root = await fileTree();
  const cache = path.join(root, "openclaw");
  const directory = path.join(cache, "2026.9.6", "1000-100");
  await fs.mkdir(directory, { recursive: true });
  return { root, cache, directory };
}

it("remains synchronously importable from CommonJS bundles", async () => {
  const outfile = path.join(tempDirs.make("openclaw-cache-commonjs-"), "cache.cjs");
  await build({
    entryPoints: [modulePath],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
  });
  await run(process.execPath, ["-e", `require(${JSON.stringify(outfile)})`], { env: {} });
});

it("prewarms the release graph, respecting the disabled cache policy", async () => {
  const root = await fileTree({
    "package.json": '{"type":"module","version":"2026.10.1"}',
    "dist/build-info.json": '{"buildId":"prewarm-release"}',
    "dist/gateway-prewarm.js": `
    import { writeFileSync } from "node:fs";
    import { getCompileCacheDir } from "node:module";
    writeFileSync(new URL("../loaded", import.meta.url), getCompileCacheDir());
  `,
  });
  const launcher = path.join(root, "gateway-prewarm.mjs");
  for (const name of collectPackageRootModules(["gateway-prewarm.mjs"])) {
    await fs.copyFile(new URL(`../../${name}`, import.meta.url), path.join(root, name));
  }
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_COMPILE_CACHE: path.join(root, "cache") };
  delete env.NODE_DISABLE_COMPILE_CACHE;
  await run(process.execPath, [launcher], { env: { ...env, NODE_DISABLE_COMPILE_CACHE: "1" } });
  await expect(fs.stat(path.join(root, "loaded"))).rejects.toMatchObject({ code: "ENOENT" });
  await run(process.execPath, [launcher], {
    env: { ...env, NODE_COMPILE_CACHE: undefined, TMPDIR: root, TMP: root, TEMP: root },
  });
  const loaded = await fs.readFile(path.join(root, "loaded"), "utf8");
  expect(loaded).toContain(path.join(root, "node-compile-cache", "openclaw", "2026.10.1"));
  expect((await fs.readdir(loaded)).length).toBeGreaterThan(0);
});

it("does not activate native bytecode caching when disabled", async () => {
  const root = await fileTree();
  const cache = path.join(root, "cache");
  const script = `
      import { enableCompileCache, getCompileCacheDir } from "node:module";
      import { setImmediate as nextTurn } from "node:timers/promises";
      import { scheduleOpenClawCompileCacheFlush } from ${JSON.stringify(helperUrl.href)};
      enableCompileCache(${JSON.stringify(cache)});
      scheduleOpenClawCompileCacheFlush();
      await nextTurn();
      process.stdout.write(String(getCompileCacheDir()));
    `;
  const { stdout } = await evalModule(script, {
    ...process.env,
    NODE_COMPILE_CACHE: undefined,
    NODE_COMPILE_CACHE_READONLY: undefined,
    NODE_DISABLE_COMPILE_CACHE: "1",
    NODE_OPTIONS: undefined,
  });
  expect(stdout).toBe("undefined");
  await expect(fs.stat(cache)).rejects.toMatchObject({ code: "ENOENT" });
});

it("still scopes an inherited Gateway cache without a real launcher channel", async () => {
  const root = await fileTree();
  const { stdout } = await evalModule(
    `
    import { resolveOpenClawCompileCacheRespawnEnv } from ${JSON.stringify(helperUrl.href)};
    const env = resolveOpenClawCompileCacheRespawnEnv({
      directory: ${JSON.stringify(path.join(root, "candidate-cache"))},
      foregroundGateway: true,
    });
    process.stdout.write(JSON.stringify(env));
  `,
    {
      NODE_COMPILE_CACHE: path.join(root, "inherited-cache"),
      OPENCLAW_LAUNCHER_IPC: "1",
    },
  );
  expect(JSON.parse(stdout)).toMatchObject({
    NODE_DISABLE_COMPILE_CACHE: "1",
    OPENCLAW_PACKAGED_COMPILE_CACHE_RESPAWNED: "gateway",
    NODE_COMPILE_CACHE: path.join(root, "candidate-cache"),
  });
});

it.each([
  { name: "glibc", expected: "2" },
  { name: "glibc with the compile cache disabled", disabledCache: true, expected: "2" },
  { name: "glibc with an owner value", value: "4" },
  { name: "glibc with an empty owner value", value: "" },
  { name: "musl", glibc: undefined },
  { name: "macOS", platform: "darwin" },
  { name: "Windows", platform: "win32" },
  { name: "another command", foregroundGateway: false },
])("limits malloc arenas only for an unconfigured glibc Gateway: $name", async (options) => {
  const { platform, glibc, value, expected, disabledCache, foregroundGateway } = {
    platform: "linux",
    glibc: "2.41",
    value: undefined,
    expected: undefined,
    disabledCache: false,
    foregroundGateway: true,
    ...options,
  };
  const env = {
    ...(value === undefined ? {} : { MALLOC_ARENA_MAX: value }),
    ...(disabledCache ? { NODE_DISABLE_COMPILE_CACHE: "1" } : {}),
  };
  const { stdout } = await evalModule(`
    import { resolveOpenClawCompileCacheRespawnEnv } from ${JSON.stringify(helperUrl.href)};
    Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
    process.execve = () => {};
    process.report.getReport = () => ({ header: ${JSON.stringify({ glibcVersionRuntime: glibc })} });
    const next = resolveOpenClawCompileCacheRespawnEnv({
      directory: undefined,
      env: ${JSON.stringify(env)},
      foregroundGateway: ${foregroundGateway},
    });
    process.stdout.write(JSON.stringify(next ?? null));
  `);
  expect(JSON.parse(stdout)).toEqual(expected ? { ...env, MALLOC_ARENA_MAX: expected } : null);
});

it("drops an inherited Gateway cache if the scoped Windows path is too long during Node recovery", async () => {
  const { stdout, stderr } = await evalModule(`
    import { resolveOpenClawCompileCacheDirectory, resolveOpenClawCompileCacheRespawnEnv } from ${JSON.stringify(helperUrl.href)};
    Object.defineProperty(process, "platform", { value: "win32" });
    const env = { NODE_COMPILE_CACHE: process.cwd().padEnd(190, "a") };
    const directory = resolveOpenClawCompileCacheDirectory({ installRoot: process.cwd(), env, foregroundGateway: true });
    const next = resolveOpenClawCompileCacheRespawnEnv({ directory, env, foregroundGateway: true, replacingRuntime: true });
    process.stdout.write(JSON.stringify(next ?? env));
  `);
  expect(stderr).toContain("Windows cache path exceeds 200 characters");
  expect(JSON.parse(stdout)).toEqual({ NODE_DISABLE_COMPILE_CACHE: "1" });
});

async function maintainCompileCache(directory: string) {
  await run(process.execPath, [modulePath, "--maintain", directory], { env: {} });
}

it.each([
  ["another-app", "1000-100"],
  ["openclaw", "unowned"],
])("preserves unqualified cache directories: %s/%s", async (owner, marker) => {
  const root = await fileTree({ [`${owner}/2026.9.6/2000-100/bytecode`]: "keep" });
  const version = path.join(root, owner, "2026.9.6");
  const sibling = path.join(version, "2000-100");
  await maintainCompileCache(path.join(version, marker));
  expect(await fs.readdir(version)).toEqual(["2000-100"]);
  expect(await fs.readFile(path.join(sibling, "bytecode"), "utf8")).toBe("keep");
});

async function sparseFile(file: string, bytes: number) {
  await fs.writeFile(file, "");
  await fs.truncate(file, bytes);
}

it("keeps inherited cache namespaces flat and retains recently prepared builds", async () => {
  const root = await fileTree({ "package.json": '{"version":"2026.9.6"}' });
  await fs.mkdir(path.join(root, "dist"));
  const base = path.join(root, "cache");
  let inherited = path.join(base, "openclaw", "2026.9.6", "build-legacy");
  const directories = new Map<string, string>();
  for (let invocation = 0; invocation < 4; invocation++) {
    const buildId = `2026.9.7-release-c074824a27c${invocation % 2}-2026-09-29T23-33-45.013Z`;
    await fs.writeFile(path.join(root, "dist", "build-info.json"), JSON.stringify({ buildId }));
    const options = { installRoot: root, env: { NODE_COMPILE_CACHE: inherited } };
    const directory = expectDefined(
      resolveOpenClawCompileCacheDirectory(options),
      "cache directory",
    );
    expect(path.dirname(directory)).toBe(path.join(base, "openclaw", "2026.9.6"));
    expect(path.basename(directory)).toMatch(/^[a-f0-9]{16}$/);
    if (directories.has(buildId)) {
      expect(directory).toBe(directories.get(buildId));
    } else {
      expect([...directories.values()]).not.toContain(directory);
      directories.set(buildId, directory);
    }
    await fs.mkdir(directory, { recursive: true });
    await sparseFile(path.join(directory, "bytecode"), 32 * MiB);
    await maintainCompileCache(directory);
    expect((await fs.readdir(path.dirname(directory))).toSorted()).toEqual(
      [...directories.values()].map((value) => path.basename(value)).toSorted(),
    );
    inherited = directory;
  }
});

it("prunes old bytecode and caps 600 MiB across releases without touching neighboring caches", async () => {
  const { root, cache, directory } = await cacheFixture();
  const candidate = path.join(cache, "2026.9.7", "2000-100");
  await fs.mkdir(candidate, { recursive: true });
  await fs.writeFile(path.join(root, "another-app"), "keep");
  for (let index = 0; index < 6; index++) {
    await sparseFile(path.join(index < 3 ? directory : candidate, `bytecode-${index}`), 100 * MiB);
  }
  const old = path.join(directory, "expired");
  await fs.writeFile(old, "old");
  const expired = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await fs.utimes(old, expired, expired);
  await fs.utimes(cache, expired, expired);
  await maintainCompileCache(directory);
  const files = (await listDirectoryTreeStrict(cache))
    .map((walkEntry) => walkEntry.dirent)
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
  const bytes = (await Promise.all(files.map(async (file) => (await fs.stat(file)).size))).reduce(
    (total, size) => total + size,
    0,
  );
  expect(bytes).toBe(500 * MiB);
  expect(files).not.toContain(old);
  expect(await fs.readFile(path.join(root, "another-app"), "utf8")).toBe("keep");
});

it("leaves failed pruning eligible for the next invocation", async () => {
  const { cache, directory } = await cacheFixture();
  const file = path.join(directory, "oversized");
  await sparseFile(file, 600 * MiB);
  await fs.utimes(cache, new Date(0), new Date(0));
  const { stdout } = await evalModule(`
    import fs from "node:fs/promises";
    fs.unlink = async () => {
      process.stdout.write(String((await fs.stat(${JSON.stringify(cache)})).mtimeMs));
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    };
    process.argv = [process.execPath, ${JSON.stringify(modulePath)}, "--maintain", ${JSON.stringify(directory)}];
    await import(${JSON.stringify(helperUrl.href)});
  `);
  expect(stdout).toBe("0");
  expect((await fs.stat(cache)).mtimeMs).toBe(0);
  expect((await fs.stat(file)).size).toBe(600 * MiB);
  await maintainCompileCache(directory);
  await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await fs.stat(cache)).mtimeMs).toBeGreaterThan(0);
});

it("makes bounded progress through tiny entries without claiming an incomplete pass", async () => {
  const { root, cache, directory } = await cacheFixture();
  const inventory = path.join(root, "inventory.json");
  await fs.writeFile(
    inventory,
    JSON.stringify(Array.from({ length: 20_000 }, (_, i) => "bytecode-" + i)),
  );
  await fs.utimes(cache, new Date(0), new Date(0));
  const results = [];
  for (let pass = 0; pass < 2; pass++) {
    const { stdout } = await evalModule(`
    import fs from "node:fs/promises";
    import path from "node:path";
    const cache = ${JSON.stringify(cache)};
    const inventory = ${JSON.stringify(inventory)};
    const files = new Set(JSON.parse(await fs.readFile(inventory, "utf8")));
    const lstat = fs.lstat;
    fs.lstat = async target => files.has(path.basename(target))
      ? { size: 1, mtimeMs: Date.now() } : lstat(target);
    let visited = 0;
    fs.opendir = async () => ({ async *[Symbol.asyncIterator]() {
      for (const name of files) {
        visited++;
        yield { name, isDirectory: () => false, isFile: () => true };
      }
    }});
    fs.unlink = async target => { files.delete(path.basename(target)); };
    const rmdir = fs.rmdir;
    let finished;
    const completion = new Promise(resolve => { finished = resolve; });
    fs.rmdir = async target => { await rmdir(target); finished(); };
    process.argv = [process.execPath, ${JSON.stringify(modulePath)}, "--maintain", ${JSON.stringify(directory)}];
    await import(${JSON.stringify(helperUrl.href)});
    await completion;
    await fs.writeFile(inventory, JSON.stringify([...files]));
    process.stdout.write(JSON.stringify({ visited, remaining: files.size, mtimeMs: (await fs.stat(cache)).mtimeMs }));
  `);
    results.push(JSON.parse(stdout));
  }
  const [partial, completed] = results;
  expect(partial.visited).toBeLessThanOrEqual(16_385);
  expect(partial.remaining).toBeLessThan(20_000);
  expect(partial.remaining).toBeGreaterThan(4096);
  expect(partial.mtimeMs).toBe(0);
  expect(completed.remaining).toBeLessThanOrEqual(4096);
  expect(completed.mtimeMs).toBeGreaterThan(0);
});

it.each(["root", "version", "build"] as const)("rejects the %s cache symlink", async (boundary) => {
  const root = await fileTree({ "outside/keep": "keep" });
  const outside = path.join(root, "outside");
  const cache = path.join(root, "cache", "openclaw");
  const version = path.join(cache, "2026.9.6");
  const directory = path.join(version, "1000-100");
  const target = boundary === "root" ? cache : boundary === "version" ? version : directory;
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.symlink(outside, target, process.platform === "win32" ? "junction" : "dir");
  await maintainCompileCache(directory);
  expect(await fs.readdir(outside)).toEqual(["keep"]);
});
