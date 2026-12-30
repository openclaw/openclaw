import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolvePluginInstallPreflight } from "../cli/plugins-install-preflight.js";
import { runCommandWithTimeout } from "../process/exec.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { installPluginFromGitSpec } from "./git-install.js";
import { resolvePluginGitRepoDir } from "./install-paths.js";
import {
  requestDeferredPluginInstall,
  takePluginInstallTransaction,
} from "./install-transaction.js";
import { writeArtifacts } from "./public-surface.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterAll);

describe("git install target ownership", () => {
  let state: OpenClawTestState;
  let sourceSeed: string;
  let sourceDir: string;
  let spec: string;
  const operatorNote = "keep this checkout";

  async function git(cwd: string, ...args: string[]) {
    const result = await runCommandWithTimeout(["git", ...args], { cwd, timeoutMs: 10_000 });
    expect(result.code, result.stderr).toBe(0);
    return result.stdout.trim();
  }
  const head = (dir = sourceDir) => git(dir, "rev-parse", "HEAD");
  async function commitPlugin(pluginId: string, version: string, root = sourceDir) {
    writeArtifacts(root, {
      "package.json": { name: "git-fixture", version, openclaw: { extensions: ["index.js"] } },
      "openclaw.plugin.json": { id: pluginId, configSchema: { type: "object", properties: {} } },
      "index.js": `export default ${JSON.stringify(version)};\n`,
    });
    await git(root, "add", ".");
    await git(root, "-c", "commit.gpgsign=false", "commit", "-m", version);
    return await head(root);
  }

  async function install(options: Partial<Parameters<typeof installPluginFromGitSpec>[0]> = {}) {
    const result = await installPluginFromGitSpec({ spec, ...options });
    if (!result.ok) {
      throw new Error(result.error);
    }
    return result;
  }
  const read = (root: string, name: string) => fs.readFile(path.join(root, name), "utf8");

  beforeAll(async () => {
    sourceSeed = tempDirs.make("openclaw-git-install-seed-");
    await git(sourceSeed, "init", "--initial-branch=main");
    await git(sourceSeed, "config", "user.name", "OpenClaw Test");
    await git(sourceSeed, "config", "user.email", "test@openclaw.invalid");
    await commitPlugin("demo", "1.0.0", sourceSeed);
  });

  beforeEach(async () => {
    state = await createOpenClawTestState({ label: "git-install-target" });
    vi.stubEnv("NPM_CONFIG_GLOBALCONFIG", await state.writeText("global-npmrc", ""));
    sourceDir = state.path("source");
    await fs.cp(sourceSeed, sourceDir, { recursive: true });
    spec = `git:${pathToFileURL(sourceDir).href}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await state.cleanup();
  });

  it.each(["branch", "annotated-tag", "short-commit"] as const)(
    "installs the requested %s revision from a real Git repository",
    async (kind) => {
      await git(sourceDir, "switch", "-c", "feature/demo");
      const featureCommit = await commitPlugin("demo", "2.0.0");
      await git(sourceDir, "-c", "tag.gpgsign=false", "tag", "-a", "release", "-m", "release");
      await git(sourceDir, "switch", "main");
      const refs = {
        branch: "feature/demo",
        "annotated-tag": "release",
        "short-commit": featureCommit.slice(0, 12),
      };
      const ref = refs[kind];
      const result = await install({
        spec: `${spec}#${ref}`,
        expectedPluginId: "demo",
      });
      expect(result).toMatchObject({
        version: "2.0.0",
        git: { ref, commit: featureCommit },
      });
      expect(await head(result.targetDir)).toBe(featureCommit);
      await expect(read(result.targetDir, "index.js")).resolves.toBe('export default "2.0.0";\n');
      if (kind === "branch") {
        await git(sourceDir, "switch", "feature/demo");
        const nextCommit = await commitPlugin("demo", "3.0.0");
        await git(sourceDir, "switch", "main");
        const updated = await installPluginFromGitSpec({
          spec: `${spec}#${ref}`,
          mode: "update",
          expectedPluginId: "demo",
        });
        expect(updated).toMatchObject({
          ok: true,
          version: "3.0.0",
          targetDir: result.targetDir,
          git: { ref, commit: nextCommit },
        });
        expect(await head(result.targetDir)).toBe(nextCommit);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "updates a hosted file URL at its original checkout",
    async () => {
      const url = pathToFileURL(sourceDir).href.replace("file://", "file://buildbox");
      spec = `git:${url}`;
      const installed = await install();
      const commit = await commitPlugin("demo", "2.0.0");
      const updated = await install({ mode: "update", expectedPluginId: "demo" });
      expect(updated).toMatchObject({
        targetDir: installed.targetDir,
        version: "2.0.0",
        git: { url, commit },
      });
      expect(await head(updated.targetDir)).toBe(commit);
    },
  );

  it.skipIf(process.platform === "win32")(
    "updates a local checkout with an embedded newline",
    async () => {
      const original = sourceDir;
      sourceDir += "\nbreak.git";
      await fs.rename(original, sourceDir);
      const url = pathToFileURL(sourceDir).href.replace("%0A", "\n");
      spec = `git:${url}`;
      const installed = await install();
      const commit = await commitPlugin("demo", "2.0.0");
      const updated = await install({ mode: "update", expectedPluginId: "demo" });
      expect(updated).toMatchObject({
        targetDir: installed.targetDir,
        version: "2.0.0",
        git: { url, commit },
      });
      expect(await head(updated.targetDir)).toBe(commit);
    },
  );

  it.runIf(process.platform === "linux")(
    "updates from a byte-named .git sibling ahead of an ordinary file",
    async () => {
      const installed = await install();
      const commit = await commitPlugin("demo", "2.0.0");
      const base = Buffer.concat([Buffer.from(sourceDir), Buffer.from([0xff])]);
      await fs.rename(sourceDir, Buffer.concat([base, Buffer.from(".git")]));
      await fs.writeFile(base, "ordinary file");
      const config = state.path("gitconfig");
      vi.stubEnv("GIT_CONFIG_GLOBAL", config);
      await fs.writeFile(
        config,
        Buffer.concat([
          Buffer.from('[url "'),
          base,
          Buffer.from(`"]\n\tinsteadOf = ${pathToFileURL(sourceDir).href}\n`),
        ]),
      );

      const updated = await install({ mode: "update", expectedPluginId: "demo" });
      expect(updated).toMatchObject({
        targetDir: installed.targetDir,
        version: "2.0.0",
        git: { commit },
      });
      expect(await head(updated.targetDir)).toBe(commit);
      expect(await fs.readFile(base, "utf8")).toBe("ordinary file");
    },
  );

  it.runIf(process.platform === "linux")(
    "updates through a relative rewrite from a non-ASCII working directory",
    async () => {
      const installed = await install();
      const commit = await commitPlugin("demo", "2.0.0");
      const cwd = state.path("café");
      await fs.mkdir(cwd);
      const config = state.path("gitconfig");
      vi.stubEnv("GIT_CONFIG_GLOBAL", config);
      await fs.writeFile(
        config,
        `[url "../source"]\n\tinsteadOf = ${pathToFileURL(sourceDir).href}\n`,
      );

      const caller = process.cwd();
      process.chdir(cwd);
      try {
        const updated = await install({ mode: "update", expectedPluginId: "demo" });
        expect(updated).toMatchObject({
          targetDir: installed.targetDir,
          version: "2.0.0",
          git: { commit },
        });
        expect(await head(updated.targetDir)).toBe(commit);
      } finally {
        process.chdir(caller);
      }
    },
  );

  it("allows an update when both branch-conditioned mirrors are external", async () => {
    const installed = await install();
    const commit = await commitPlugin("demo", "2.0.0");
    const mirror = state.path("mirror");
    await fs.cp(sourceDir, mirror, { recursive: true });
    vi.stubEnv(
      "GIT_CONFIG_GLOBAL",
      await state.writeText(
        "gitconfig",
        '[init]\n  defaultBranch = staging\n[includeIf "onbranch:staging"]\n  path = mirror-config\n',
      ),
    );
    await state.writeText(
      "mirror-config",
      `[url "${pathToFileURL(mirror).href}"]\n  insteadOf = ${pathToFileURL(sourceDir).href}\n`,
    );
    const updated = await install({ mode: "update", expectedPluginId: "demo" });
    expect(updated).toMatchObject({
      targetDir: installed.targetDir,
      version: "2.0.0",
      git: { commit },
    });
    expect(await head(updated.targetDir)).toBe(commit);
  });

  it("updates without applying an insteadOf rule enabled only after checkout", async () => {
    const installed = await install();
    const commit = await commitPlugin("demo", "2.0.0");
    const config = state.path("gitconfig");
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    await fs.writeFile(
      config,
      '[init]\n  defaultBranch = staging\n[includeIf "onbranch:main"]\n  path = after-checkout\n',
    );
    await fs.writeFile(
      state.path("after-checkout"),
      `[url "${pathToFileURL(state.path("missing")).href}"]\n  insteadOf = ${pathToFileURL(sourceDir).href}\n`,
    );

    const updated = await install({ mode: "update", expectedPluginId: "demo" });
    expect(updated).toMatchObject({
      targetDir: installed.targetDir,
      version: "2.0.0",
      git: { commit },
    });
    expect(await head(updated.targetDir)).toBe(commit);
  });

  it("updates through a Git rewrite containing a literal hash", async () => {
    const installed = await install();
    const commit = await commitPlugin("demo", "2.0.0");
    const checkout = state.path("team#blue", "demo.git");
    await fs.mkdir(path.dirname(checkout));
    await fs.rename(sourceDir, checkout);
    const url = pathToFileURL(sourceDir).href;
    const rewritten = pathToFileURL(checkout).href.replace("%23", "#");
    vi.stubEnv(
      "GIT_CONFIG_GLOBAL",
      await state.writeText("gitconfig", `[url "${rewritten}"]\n  insteadOf = ${url}\n`),
    );

    const updated = await install({ mode: "update", expectedPluginId: "demo" });
    expect(updated).toMatchObject({
      targetDir: installed.targetDir,
      version: "2.0.0",
      git: { url, commit },
    });
    expect(await head(updated.targetDir)).toBe(commit);
    expect(await git(updated.targetDir, "config", "--get", "remote.origin.url")).toBe(url);
  });

  it("preserves a local Git source reached through an alias of the managed checkout", async () => {
    const gitDir = state.path("git");
    const target = resolvePluginGitRepoDir(gitDir, spec);
    const commit = await head();
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.rename(sourceDir, target);
    await fs.symlink(target, sourceDir, "junction");
    await fs.writeFile(path.join(target, "operator-note.txt"), operatorNote);

    const result = await installPluginFromGitSpec({ spec, gitDir, mode: "update" });
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("overlaps the install directory"),
    });
    expect(await head()).toBe(commit);
    expect(await read(sourceDir, "operator-note.txt")).toBe(operatorNote);
  });

  it("updates a plugin when the managed Git directory is inside the source checkout", async () => {
    const gitDir = path.join(sourceDir, ".openclaw", "git");
    await fs.appendFile(path.join(sourceDir, ".git", "info", "exclude"), "\n/.openclaw/\n");
    const installed = await install({ gitDir });
    const commit = await commitPlugin("demo", "2.0.0");
    await fs.writeFile(path.join(sourceDir, "operator-note.txt"), operatorNote);

    const updated = await install({ gitDir, mode: "update", expectedPluginId: "demo" });
    expect(updated).toMatchObject({ targetDir: installed.targetDir, version: "2.0.0" });
    expect(await head(updated.targetDir)).toBe(commit);
    expect(await head()).toBe(commit);
    expect(await read(sourceDir, "operator-note.txt")).toBe(operatorNote);
  });

  it("installs a local-path source without sharing its Git object files", async () => {
    const commit = await head();
    const objectPath = path.join("objects", commit.slice(0, 2), commit.slice(2));
    const sourceObject = path.join(sourceDir, ".git", objectPath);
    let reviewedIndex: string | undefined;
    const installed = await install({
      spec: "git:" + path.join(sourceDir, ".git"),
      onBeforePluginArtifactCommit: async ({ stagedArtifactDir }) => {
        reviewedIndex = await read(stagedArtifactDir, "index.js");
      },
    });

    expect(reviewedIndex).toBe('export default "1.0.0";\n');
    await expect(read(installed.targetDir, "index.js")).resolves.toBe(reviewedIndex);
    expect((await fs.stat(sourceObject)).nlink).toBe(1);
    expect((await fs.stat(path.join(installed.targetDir, ".git", objectPath))).nlink).toBe(1);
    expect(await head(installed.targetDir)).toBe(commit);
  });

  it("restores the prior checkout when a deferred Git update is rolled back", async () => {
    const installed = await install();
    await fs.writeFile(path.join(installed.targetDir, "operator-note.txt"), operatorNote);
    const nextCommit = await commitPlugin("demo", "2.0.0");
    const updated = await install(
      requestDeferredPluginInstall({ spec, mode: "update" as const, expectedPluginId: "demo" }),
    );
    expect(await head(updated.targetDir)).toBe(nextCommit);
    const transaction = expectDefined(takePluginInstallTransaction(updated), "deferred update");
    await transaction.rollback();

    expect(await head(installed.targetDir)).toBe(installed.git.commit);
    await expect(read(installed.targetDir, "index.js")).resolves.toBe('export default "1.0.0";\n');
    await expect(read(installed.targetDir, "operator-note.txt")).resolves.toBe(operatorNote);
  });

  it("refuses a deferred reinstall even when the source changes plugin id", async () => {
    const installed = await install();
    const markerPath = path.join(installed.targetDir, "operator-note.txt");
    await fs.writeFile(markerPath, operatorNote);
    await commitPlugin("renamed-demo", "2.0.0");

    const result = await installPluginFromGitSpec(
      requestDeferredPluginInstall({ spec, mode: "install" as const }),
    );
    await takePluginInstallTransaction(result)?.commit();
    expect.soft(result).toEqual({
      ok: false,
      error: `plugin already exists: ${installed.targetDir} (delete it first)`,
    });
    expect.soft(await head(installed.targetDir)).toBe(installed.git.commit);
    await expect.soft(fs.readFile(markerPath, "utf8")).resolves.toBe(operatorNote);
    await expect
      .soft(read(installed.targetDir, "openclaw.plugin.json"))
      .resolves.toContain('"id":"demo"');
  });

  it("refuses default and dry-run reinstalls but allows an explicit force replacement", async () => {
    const installed = await install();
    const nextCommit = await commitPlugin("demo", "2.0.0");
    const refusal = {
      ok: false,
      error: `plugin already exists: ${installed.targetDir} (delete it first)`,
    };
    expect(await installPluginFromGitSpec({ spec })).toEqual(refusal);
    expect(await installPluginFromGitSpec({ spec, dryRun: true })).toEqual(refusal);

    const preflight = await resolvePluginInstallPreflight({
      raw: spec,
      opts: { force: true },
      allowInstallPolicyWarningPrompt: false,
    });
    if (!preflight.ok) {
      throw new Error(preflight.error);
    }
    expect(preflight.installMode).toBe("update");
    const updated = await installPluginFromGitSpec({ spec, mode: preflight.installMode });
    expect(updated).toMatchObject({ ok: true, targetDir: installed.targetDir, version: "2.0.0" });
    expect(await head(installed.targetDir)).toBe(nextCommit);
  });

  it("installs a missing update target and preserves it when a tracked update changes plugin id", async () => {
    const installed = await install({ mode: "update", expectedPluginId: "demo" });
    await commitPlugin("renamed-demo", "2.0.0");
    const updated = await installPluginFromGitSpec({
      spec,
      mode: "update",
      expectedPluginId: "demo",
    });
    expect(updated).toMatchObject({
      ok: false,
      error: "plugin id mismatch: expected demo, got renamed-demo",
    });
    expect(await head(installed.targetDir)).toBe(installed.git.commit);
  });
});
