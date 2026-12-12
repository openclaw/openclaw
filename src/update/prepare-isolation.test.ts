import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { pnpmLockfileDocuments } from "../../scripts/lib/pnpm-lockfile-documents.mjs";
import { createPnpmRunnerSpawnSpec } from "../../scripts/pnpm-runner.mts";
import { prepareGit } from "./prepare-git.js";
import { bin, executable, node, repository, root } from "./prepare.test-support.js";

const exec = promisify(execFile);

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
  // The pinned binary still resolves its own config dependency from the lock's environment.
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

it("does not announce a successful native inspection when its target classifier refuses a blob", async () => {
  const target = await repository();
  const sha = (
    await exec("git", ["-C", target.checkout, "rev-parse", "HEAD:package.json"])
  ).stdout.trim();
  const onStep = vi.fn();
  const result = await prepareGit({
    ...target,
    sha,
    staging: path.join(root, "staging"),
    node,
    timeoutMs: 30_000,
    onStep,
  });
  expect(result).toMatchObject({ ok: false, reason: "fetch-failed" });
  expect(onStep).toHaveBeenCalledWith("git-resolve-target", "in_progress");
  expect(onStep).not.toHaveBeenCalledWith("git-resolve-target", "completed");
});
