import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { pnpmLockfileDocuments } from "../../scripts/lib/pnpm-lockfile-documents.mjs";
import { createPnpmRunnerSpawnSpec } from "../../scripts/pnpm-runner.mts";
import { prepareGit } from "./prepare-git.js";
import { bin, executable, node, repository, root } from "./prepare.test-support.js";
import { resolvePrefix } from "./store.js";

const exec = promisify(execFile);

it.each([
  { override: undefined, cacheError: undefined },
  { override: " \t ", cacheError: undefined },
  ...["EACCES", "ENOSPC", "EDQUOT", "EROFS"].map((cacheError) => ({
    override: undefined,
    cacheError,
  })),
])(
  "prepares releases with cache override $override and default cache error $cacheError",
  async ({ override, cacheError }) => {
    const target = await repository();
    const commands = path.join(root, "build-environment.jsonl");
    const pnpm = (await fs.readFile(path.join(bin, "pnpm"), "utf8")).replace(/^#![^\n]*\n/u, "");
    await executable(
      "pnpm",
      `require('node:fs').appendFileSync(${JSON.stringify(commands)}, JSON.stringify({
  command: process.argv[2], cacheRoot: process.env.BUILD_ALL_CACHE_ROOT, path: process.env.PATH
}) + '\\n');
${pnpm}`,
    );
    vi.stubEnv("BUILD_ALL_CACHE_ROOT", path.join(root, "ambient-cache"));
    const env = {
      ...process.env,
      OPENCLAW_STATE_DIR: path.join(root, "selected-state"),
      BUILD_ALL_CACHE_ROOT: override,
      PATH: `${path.join(root, "selected-path")}${path.delimiter}${process.env.PATH}`,
    };
    const expectedCache = path.join(resolvePrefix(env), ".artifacts", "build-all-cache");
    if (cacheError) {
      const writeFile = fs.writeFile.bind(fs);
      vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
        if (typeof file === "string" && file.startsWith(expectedCache + path.sep)) {
          throw Object.assign(new Error("default cache storage unavailable"), {
            code: cacheError,
          });
        }
        await writeFile(file, data, options);
      });
    }
    const expectedBuilds: Array<{ command: string; cacheRoot: string; path: string }> = [];
    for (const generation of ["first", "second"]) {
      const prepared = await prepareGit({
        ...target,
        staging: path.join(root, generation),
        node,
        env,
        timeoutMs: 30_000,
      });
      expect(prepared, JSON.stringify(prepared)).toMatchObject({ ok: true });
      expectedBuilds.push({
        command: "build",
        cacheRoot: cacheError
          ? path.join(root, generation, "openclaw", ".artifacts", "build-all-cache")
          : expectedCache,
        path: `${bin}${path.delimiter}${env.PATH}`,
      });
    }
    const observed: Array<{ command: string; cacheRoot: string; path: string }> = (
      await fs.readFile(commands, "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(observed.filter(({ command }) => command === "build")).toEqual(expectedBuilds);
    expect(process.env.BUILD_ALL_CACHE_ROOT).toBe(path.join(root, "ambient-cache"));
    expect(env.BUILD_ALL_CACHE_ROOT).toBe(override);
  },
);

it.each(["absolute", "relative"])("preserves an explicit %s build cache override", async (kind) => {
  const target = await repository();
  const observed = path.join(root, "cache-root.txt");
  const pnpm = (await fs.readFile(path.join(bin, "pnpm"), "utf8")).replace(/^#![^\n]*\n/u, "");
  await executable(
    "pnpm",
    `if (process.argv[2] === 'build') require('node:fs').writeFileSync(${JSON.stringify(observed)}, process.env.BUILD_ALL_CACHE_ROOT ?? '');
${pnpm}`,
  );
  const override = kind === "absolute" ? path.join(root, "custom-cache") : "  .cache/build  ";
  const result = await prepareGit({
    ...target,
    staging: path.join(root, "staging"),
    node,
    env: { ...process.env, BUILD_ALL_CACHE_ROOT: override },
    timeoutMs: 30_000,
  });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  expect(await fs.readFile(observed, "utf8")).toBe(override);
});

it.each([false, true])(
  "keeps an unusable cache from blocking a build only when it is the default (explicit=%s)",
  async (explicit) => {
    const target = await repository();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      OPENCLAW_STATE_DIR: path.join(root, "selected-state"),
      BUILD_ALL_CACHE_ROOT: undefined,
    };
    const sharedCache = path.join(resolvePrefix(env), ".artifacts", "build-all-cache");
    await fs.mkdir(path.dirname(sharedCache), { recursive: true });
    await fs.writeFile(sharedCache, "not a cache directory");
    if (explicit) {
      env.BUILD_ALL_CACHE_ROOT = sharedCache;
    }
    const pnpm = (await fs.readFile(path.join(bin, "pnpm"), "utf8")).replace(/^#![^\n]*\n/u, "");
    await executable(
      "pnpm",
      `if (process.argv[2] === 'build') {
  const fs = require('node:fs');
  const cache = process.env.BUILD_ALL_CACHE_ROOT;
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(require('node:path').join(cache, 'cached.txt'), 'verified fixture artifact');
}
${pnpm}`,
    );
    const staging = path.join(root, "staging");
    const result = await prepareGit({ ...target, staging, node, env, timeoutMs: 30_000 });
    if (explicit) {
      expect(result).toMatchObject({ ok: false, reason: "build-failed" });
    } else {
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
      expect(
        await fs.readFile(
          path.join(staging, "openclaw", ".artifacts", "build-all-cache", "cached.txt"),
          "utf8",
        ),
      ).toBe("verified fixture artifact");
    }
    expect(await fs.readFile(sharedCache, "utf8")).toBe("not a cache directory");
  },
);

it("isolates release dependencies from the serving checkout's custom virtual store", async () => {
  const pnpm = createPnpmRunnerSpawnSpec({
    env: {
      ...process.env,
      PATH: (process.env.PATH ?? "")
        .split(path.delimiter)
        .filter((entry) => entry !== bin)
        .join(path.delimiter),
    },
    pnpmArgs: ["exec", "node", "-p", "process.env.npm_execpath"],
  });
  const pnpmPath = (await exec(pnpm.command, pnpm.args, pnpm.options)).stdout.trim();
  const target = await repository();
  const dependency = path.join(root, "package");
  await fs.mkdir(dependency);
  await fs.writeFile(
    path.join(dependency, "package.json"),
    JSON.stringify({ name: "fixture-dependency", version: "1.0.0" }),
  );
  await fs.writeFile(path.join(dependency, "index.js"), "module.exports = 'serving';\n");
  const archive = path.join(target.source, "fixture.tgz");
  await exec("tar", ["-czf", archive, "-C", root, "package"]);
  const manifestPath = path.join(target.source, "package.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const { packageManager } = JSON.parse(
    await fs.readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  const { environment } = pnpmLockfileDocuments(
    await fs.readFile(new URL("../../pnpm-lock.yaml", import.meta.url), "utf8"),
  );
  expect(environment).not.toBeNull();
  await fs.writeFile(
    path.join(target.source, "pnpm-lock.yaml"),
    `---\n${environment}\n---\nlockfileVersion: '9.0'\nimporters: {}\n`,
  );
  manifest.packageManager = packageManager;
  manifest.dependencies = { "fixture-dependency": "file:fixture.tgz" };
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const sharedStore = path.join(root, "shared-virtual-store");
  const workspace = `packages: [.]\nnodeLinker: isolated\nvirtualStoreType: project\nvirtualStoreDir: ${JSON.stringify(sharedStore)}\npackageImportMethod: clone-or-copy\n`;
  await fs.writeFile(path.join(target.source, "pnpm-workspace.yaml"), workspace);
  await executable(
    "pnpm",
    `
const { spawnSync } = require('node:child_process');
(async () => {
  const { createPnpmRunnerSpawnSpec } = await import(${JSON.stringify(new URL("../../scripts/pnpm-runner.mts", import.meta.url).href)});
  const spec = createPnpmRunnerSpawnSpec({ npmExecPath: ${JSON.stringify(pnpmPath)}, pnpmArgs: process.argv.slice(2) });
  const result = spawnSync(spec.command, spec.args, spec.options);
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
})().catch((error) => { console.error(error); process.exit(1); });
`,
  );
  for (const key of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
    vi.stubEnv(key, path.join(root, "home"));
  }
  vi.stubEnv("PNPM_CONFIG_VIRTUAL_STORE_DIR", sharedStore);
  const install = (cwd: string, args: string[]) =>
    exec(node, [path.join(bin, "pnpm"), "install", "--offline", "--ignore-scripts", ...args], {
      cwd,
    });
  await install(target.source, ["--lockfile-only", "--no-frozen-lockfile"]);
  await exec("git", ["-C", target.source, "add", "."]);
  await exec("git", ["-C", target.source, "commit", "-m", "custom virtual store"]);
  await exec("git", ["-C", target.source, "push", path.join(root, "remote.git"), "HEAD:main"]);
  await exec("git", ["-C", target.checkout, "pull", "--ff-only"]);
  await install(target.checkout, ["--frozen-lockfile"]);
  const servingFile = path.join(target.checkout, "node_modules", "fixture-dependency", "index.js");
  const before = await fs.readFile(servingFile);
  const sha = (await exec("git", ["-C", target.checkout, "rev-parse", "HEAD"])).stdout.trim();
  const staging = path.join(root, "staging");
  const prepared = await prepareGit({ ...target, sha, staging, node, timeoutMs: 30_000 });
  expect(prepared, JSON.stringify(prepared)).toMatchObject({ ok: true });
  const release = path.join(staging, "openclaw");
  const candidateFile = path.join(release, "node_modules", "fixture-dependency", "index.js");
  expect(path.relative(await fs.realpath(release), await fs.realpath(candidateFile))).not.toMatch(
    /^\.\./u,
  );
  await fs.writeFile(candidateFile, "module.exports = 'candidate';\n");
  expect(await fs.readFile(servingFile)).toEqual(before);
  expect(await fs.readFile(path.join(release, "pnpm-workspace.yaml"), "utf8")).toBe(workspace);
});

it("rejects a build that changes the candidate workspace during isolation", async () => {
  const target = await repository();
  const workspaceFile = "pnpm-workspace.yaml";
  const workspace = 'packages: ["."]\nvirtualStoreDir: .serving-pnpm\n';
  const buildNote = "# appended by the fixture build\n";
  await fs.writeFile(path.join(target.source, workspaceFile), workspace);
  await fs.appendFile(
    path.join(target.source, "build.cjs"),
    `\nrequire("node:fs").appendFileSync(${JSON.stringify(workspaceFile)}, ${JSON.stringify(buildNote)});\n`,
  );
  const git = (...args: string[]) => exec("git", ["-C", target.source, ...args]);
  await git("add", workspaceFile, "build.cjs");
  await git("commit", "-m", "modify workspace during build");
  await git("push", path.join(root, "remote.git"), "HEAD:main");
  await exec("git", ["-C", target.checkout, "pull", "--ff-only"]);
  const sha = (await git("rev-parse", "HEAD")).stdout.trim();
  const staging = path.join(root, "staging");
  const result = await prepareGit({ ...target, sha, staging, node, timeoutMs: 30_000 });
  expect(result).toMatchObject({ ok: false, reason: "workspace-restore-failed" });
  expect(await fs.readFile(path.join(staging, "openclaw", workspaceFile), "utf8")).toContain(
    buildNote,
  );
  expect(await fs.readFile(path.join(target.checkout, workspaceFile), "utf8")).toBe(workspace);
});
