import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { runCommandWithTimeout, type SpawnResult } from "../process/exec.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db.js";
import { createSuiteTempRootTracker } from "../test-helpers/temp-dir.js";
import { expectedNpmCommand } from "../test-utils/npm-command.js";
import { createCommandResult } from "../test-utils/npm-spec-install-test-helpers.js";
import {
  copyPackageDirInstallTransactionRequest,
  describeInstallSourceOverlap,
  installPackageDir,
  requestDeferredPackageDirInstall,
  resolvePackageDirInstallTransaction,
} from "./install-package-dir.js";
import {
  createExistingInstallFixture,
  listMatchingDirs,
  normalizeComparablePath,
  updateOptions,
} from "./install-package-dir.test-support.js";

const npmSuccess: SpawnResult = createCommandResult();

vi.mock("../process/exec.js", async () => {
  const actual = await vi.importActual<typeof import("../process/exec.js")>("../process/exec.js");
  return { ...actual, runCommandWithTimeout: vi.fn(actual.runCommandWithTimeout) };
});

async function listMatchingEntries(root: string, prefix: string): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  return entries.filter((entry) => entry.name.startsWith(prefix)).map((entry) => entry.name);
}

async function expectMissingPath(filePath: string): Promise<void> {
  await expect(fs.stat(filePath)).rejects.toHaveProperty("code", "ENOENT");
}

async function addHardlinkedFile(filePath: string, linkPath: string): Promise<void> {
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  await fs.link(filePath, linkPath);
}

async function createReboundInstallFixture(fixtureRoot: string, withExistingInstall: boolean) {
  const sourceDir = path.join(fixtureRoot, "source");
  const installBaseDir = path.join(fixtureRoot, "plugins");
  const preservedInstallRoot = path.join(fixtureRoot, "plugins-preserved");
  const outsideInstallRoot = path.join(fixtureRoot, "outside-plugins");
  const targetDir = path.join(installBaseDir, "demo");
  await fs.mkdir(sourceDir, { recursive: true });
  await fs.mkdir(installBaseDir, { recursive: true });
  await fs.mkdir(outsideInstallRoot, { recursive: true });
  if (withExistingInstall) {
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, "marker.txt"), "old");
  }
  await fs.writeFile(path.join(sourceDir, "marker.txt"), "new");
  const rebind = async () => {
    await fs.rename(installBaseDir, preservedInstallRoot);
    await fs.symlink(
      outsideInstallRoot,
      installBaseDir,
      process.platform === "win32" ? "junction" : undefined,
    );
  };
  return { installBaseDir, outsideInstallRoot, preservedInstallRoot, sourceDir, targetDir, rebind };
}

async function expectText(directory: string, expected: string, name = "marker.txt") {
  await expect(fs.readFile(path.join(directory, name), "utf8")).resolves.toBe(expected);
}

describe("installPackageDir", () => {
  const fixtureRootTracker = createSuiteTempRootTracker({
    prefix: "openclaw-install-package-dir-",
  });
  async function createFixture(name: string) {
    await fixtureRootTracker.setup();
    const fixtureRoot = await fixtureRootTracker.make(name);
    return { fixtureRoot, ...(await createExistingInstallFixture(fixtureRoot)) };
  }

  async function createSourceFixture() {
    await fixtureRootTracker.setup();
    const fixtureRoot = await fixtureRootTracker.make("case");
    const sourceDir = path.join(fixtureRoot, "source");
    const targetDir = path.join(fixtureRoot, "plugins", "demo");
    await fs.mkdir(sourceDir, { recursive: true });
    return { fixtureRoot, sourceDir, targetDir };
  }

  it("preserves install input before creating a nested staging base", async () => {
    const { sourceDir, fixtureRoot } = await createSourceFixture();
    const alias = path.join(fixtureRoot, "alias");
    await fs.symlink(sourceDir, alias, "junction");
    const result = await installPackageDir(
      updateOptions(sourceDir, path.join(alias, "new", "demo")),
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("where the install is staged"),
    });
    expect(await fs.readdir(sourceDir)).toEqual([]);
  });

  it.each(["same", "sibling", "dependencies"])(
    "preserves install input control: %s",
    async (kind) => {
      const { targetDir } = await createFixture("control");
      const source = kind === "sibling" ? targetDir + "-next" : targetDir;
      const target = kind === "dependencies" ? path.join(targetDir, "node_modules") : targetDir;
      await fs.mkdir(path.join(source, "node_modules"), { recursive: true });
      await fs.writeFile(path.join(source, "node_modules", "dep"), "ok");
      const result = await installPackageDir({
        ...updateOptions(source, target),
        publishDependenciesOnly: kind === "dependencies",
      });
      expect(result).toEqual({ ok: true });
      expect(await fs.readFile(path.join(targetDir, "node_modules", "dep"), "utf8")).toBe("ok");
      expect(await fs.stat(source)).toBeDefined();
      if (kind !== "sibling") {
        expect(await fs.readFile(path.join(targetDir, "marker.txt"), "utf8")).toBe("old");
      }
    },
  );

  async function writeManifest(
    sourceDir: string,
    overrides: {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    } = {},
  ) {
    await fs.writeFile(
      path.join(sourceDir, "package.json"),
      JSON.stringify({
        name: "demo-plugin",
        version: "1.0.0",
        dependencies: { zod: "^4.0.0" },
        ...overrides,
      }),
      "utf-8",
    );
  }

  async function createNpmFixture(overrides?: Parameters<typeof writeManifest>[1]) {
    const fixture = await createSourceFixture();
    await writeManifest(fixture.sourceDir, overrides);
    const options = {
      ...updateOptions(fixture.sourceDir, fixture.targetDir),
      mode: "install" as const,
      hasDeps: true,
      depsLogMessage: "Installing deps…",
    };
    return { ...fixture, options };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await fixtureRootTracker.cleanup();
  });

  it.each([0, 1])(
    "reports dependency settlement only after npm finishes with code %s",
    async (code) => {
      const pending = createDeferred<SpawnResult>();
      const { options } = await createNpmFixture();
      const events: import("../../packages/gateway-protocol/src/schema/plugins.js").PluginInstallActivity[] =
        [];
      vi.mocked(runCommandWithTimeout).mockReturnValue(pending.promise);
      const install = installPackageDir({
        ...options,
        logger: { activity: (event) => events.push(event) },
      });
      try {
        await vi.waitFor(() =>
          expect(events).toContainEqual(
            expect.objectContaining({ stage: "dependencies", status: "started" }),
          ),
        );
        expect(events.map(({ stage, status }) => [stage, status])).toEqual([
          ["files", "started"],
          ["files", "completed"],
          ["dependencies", "started"],
        ]);
      } finally {
        pending.resolve({
          ...npmSuccess,
          code,
          stderr: code ? "registry refused dependency" : "",
        });
        await install;
      }
      const result = await install;
      expect(result.ok).toBe(code === 0);
      expect(events.at(-1)).toEqual({ ...events[2], status: code === 0 ? "completed" : "failed" });
      if (!result.ok) {
        expect(result.error).toContain("registry refused dependency");
      }
    },
  );

  it.each(["copy", "backup"])(
    "preserves the old install when %s validation fails",
    async (phase) => {
      const { installBaseDir, sourceDir, targetDir } = await createFixture("case");
      const result = await installPackageDir({
        ...updateOptions(sourceDir, targetDir),
        depsLogMessage: "Installing deps…",
        afterCopy:
          phase === "copy"
            ? async (installedDir) => {
                expect(installedDir).not.toBe(targetDir);
                await expectText(installedDir, "new");
                throw new Error("validation boom");
              }
            : undefined,
        afterBackup:
          phase === "backup"
            ? async (backupDir) => {
                await fs.writeFile(path.join(backupDir, "local.txt"), "keep me");
                return { ok: false, error: "existing install changed" };
              }
            : undefined,
      });
      expect(result).toEqual({
        ok: false,
        error:
          phase === "copy"
            ? "post-copy validation failed: Error: validation boom"
            : "existing install changed",
      });
      await expectText(targetDir, "old");
      await expect(
        listMatchingDirs(installBaseDir, ".openclaw-install-stage-"),
      ).resolves.toHaveLength(0);
      if (phase === "backup") {
        await expectText(targetDir, "keep me", "local.txt");
        await expect(
          fs.readdir(path.join(installBaseDir, ".openclaw-install-backups")),
        ).resolves.toHaveLength(0);
      } else {
        await expect(
          listMatchingDirs(installBaseDir, ".openclaw-install-backups"),
        ).resolves.toHaveLength(0);
      }
    },
  );

  it("keeps a source directory that lives inside the update target", async () => {
    const { installBaseDir, sourceDir, targetDir } = await createFixture("case");
    const nestedSource = path.join(targetDir, "next");
    await fs.cp(sourceDir, nestedSource, { recursive: true });

    expect(await installPackageDir(updateOptions(nestedSource, targetDir))).toEqual({
      ok: false,
      error: `failed to copy plugin: source ${nestedSource} is inside the install directory ${targetDir}`,
    });
    await expectText(targetDir, "old");
    await expectText(nestedSource, "new");
    await expect(fs.readdir(installBaseDir)).resolves.toEqual(["demo"]);
  });

  it("keeps a source archive that lives inside the update target", async () => {
    const { installBaseDir, sourceDir, targetDir } = await createFixture("case");
    const archivePath = path.join(targetDir, "release.tgz");
    await fs.writeFile(archivePath, "archive");

    const result = await installPackageDir({
      ...updateOptions(sourceDir, targetDir),
      sourceArchivePath: archivePath,
    });
    expect(result).toEqual({
      ok: false,
      error: `failed to copy plugin: source ${archivePath} is inside the install directory ${targetDir}`,
    });
    await expectText(targetDir, "old");
    await expectText(targetDir, "archive", "release.tgz");
    await expect(fs.readdir(installBaseDir)).resolves.toEqual(["demo"]);
  });

  it.runIf(process.platform !== "win32").each(["inside", "outside"])(
    "preserves an archive link %s the target and its referent",
    async (location) => {
      const { fixtureRoot, sourceDir, targetDir } = await createFixture("archive-link");
      const alias = path.join(fixtureRoot, "alias");
      await fs.symlink(targetDir, alias);
      const inside = path.join(alias, "input.tgz");
      const outside = path.join(fixtureRoot, "archive.tgz");
      const [link, archive] = location === "inside" ? [inside, outside] : [outside, inside];
      await fs.writeFile(archive, "archive");
      await fs.symlink(archive, link);

      const result = await installPackageDir({
        ...updateOptions(sourceDir, targetDir),
        sourceArchivePath: link,
      });

      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining("inside the install directory"),
      });
      expect(await fs.readlink(link)).toBe(archive);
      expect(await fs.readFile(archive, "utf8")).toBe("archive");
      await expectText(targetDir, "old");
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks intermediate archive links before publication",
    async () => {
      const { fixtureRoot, targetDir, installBaseDir } = await createFixture("archive-link-chain");
      const archive = path.join(fixtureRoot, "external.tgz");
      const link = path.join(targetDir, "entry.tgz");
      const input = path.join(fixtureRoot, "input.tgz");
      await fs.writeFile(archive, "archive");
      await fs.symlink(archive, link);
      await fs.symlink(link, input);
      expect(
        describeInstallSourceOverlap({
          sourceArchivePath: input,
          targetDir,
          stageParentDir: installBaseDir,
        }),
      ).toContain("inside the install directory");
      expect(await fs.readFile(input, "utf8")).toBe("archive");
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each(
      ["packed-refs", "refs/heads/fixture", "shallow"].flatMap((ref) =>
        ["target", "external", "unresolved", "common"].map((location) => ({ ref, location })),
      ),
    )("checks linked $ref without publishing ($location)", async ({ ref, location }) => {
    const { fixtureRoot, sourceDir, targetDir, installBaseDir } =
      await createFixture("linked-refs");
    const gitDir = path.join(sourceDir, ".git");
    const commonDir = location === "common" ? path.join(fixtureRoot, "common") : gitDir;
    await fs.mkdir(gitDir);
    await fs.mkdir(path.join(commonDir, "objects"), { recursive: true });
    if (commonDir !== gitDir) {
      await fs.writeFile(path.join(gitDir, "commondir"), `${commonDir}\n`);
    }
    const storage = path.join(
      location === "target" || location === "common" ? targetDir : fixtureRoot,
      "refs-data",
    );
    if (location !== "unresolved") {
      await fs.writeFile(storage, "fixture refs");
    }
    const link = path.join(commonDir, ref);
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(storage, link);
    const overlap = describeInstallSourceOverlap({
      sourceOrigins: [{ originPath: sourceDir, originGitDir: gitDir }],
      targetDir,
      stageParentDir: installBaseDir,
    });
    if (location === "external") {
      expect(overlap).toBeUndefined();
    } else if (location === "unresolved") {
      expect(overlap).toContain("Cannot verify Git storage");
    } else {
      expect(overlap).toContain("overlaps the install directory");
    }
    expect(await fs.readlink(link)).toBe(storage);
    if (location !== "unresolved") {
      expect(await fs.readFile(link, "utf8")).toBe("fixture refs");
    }
    await expectText(targetDir, "old");
  });

  it
    .skipIf(process.platform === "win32")
    .each(
      [
        "refs/heads",
        "objects/pack",
        "reftable",
        "alternate/pack",
        "objects/ab",
        "alternate/cd",
      ].flatMap((storage) =>
        ["external", "target", "nested"].map((location) => ({ storage, location })),
      ),
    )(
    "checks linked $storage directory without publishing ($location)",
    async ({ storage, location }) => {
      const { fixtureRoot, sourceDir, targetDir, installBaseDir } =
        await createFixture("ref-directory");
      const gitDir = path.join(sourceDir, ".git");
      await fs.mkdir(path.join(gitDir, "refs"), { recursive: true });
      await fs.mkdir(path.join(gitDir, "objects"));
      if (storage.startsWith("alternate/")) {
        await fs.mkdir(path.join(gitDir, "alternate"));
        await fs.mkdir(path.join(gitDir, "objects", "info"));
        await fs.writeFile(path.join(gitDir, "objects", "info", "alternates"), "../alternate\n");
      }
      const namespace = path.join(location === "target" ? targetDir : fixtureRoot, "backing");
      await fs.mkdir(namespace);
      await fs.symlink(namespace, path.join(gitDir, storage));
      const file = path.join(namespace, storage === "reftable" ? "tables.list" : "fixture");
      if (location === "nested") {
        await fs.symlink(path.join(targetDir, "marker.txt"), file);
      } else {
        await fs.writeFile(file, "old");
      }
      const overlap = describeInstallSourceOverlap({
        sourceOrigins: [{ originPath: sourceDir, originGitDir: gitDir }],
        targetDir,
        stageParentDir: installBaseDir,
      });
      if (location === "external") {
        expect(overlap).toBeUndefined();
      } else {
        expect(overlap).toContain("overlaps the install directory");
      }
      expect(await fs.readFile(file, "utf8")).toBe("old");
    },
  );

  it.skipIf(process.platform === "win32").each(["absent", "dangling", "target", "linked-target"])(
    "distinguishes a retired alternate from unresolved Git storage (%s)",
    async (location) => {
      const { fixtureRoot, sourceDir, targetDir, installBaseDir } =
        await createFixture("alternate");
      const objects = path.join(sourceDir, ".git", "objects");
      await fs.mkdir(path.join(objects, "info"), { recursive: true });
      const alternate = path.join(location === "target" ? targetDir : fixtureRoot, "retired");
      if (location === "dangling" || location === "linked-target") {
        await fs.symlink(
          path.join(location === "linked-target" ? targetDir : fixtureRoot, "missing"),
          alternate,
        );
      }
      await fs.writeFile(path.join(objects, "info", "alternates"), `${alternate}\n`);
      const overlap = describeInstallSourceOverlap({
        sourceOrigins: [{ originPath: sourceDir }],
        targetDir,
        stageParentDir: installBaseDir,
      });
      if (location === "absent" || location === "dangling") {
        expect(overlap).toBeUndefined();
      } else {
        expect(overlap).toContain("overlaps the install directory");
      }
      await expectText(targetDir, "old");
    },
  );

  it.each(["target", "nested"])("protects a Git origin at the %s directory", async (location) => {
    const { installBaseDir, sourceDir, targetDir } = await createFixture("case");
    const sourceOriginPath = location === "target" ? targetDir : path.join(targetDir, "repo");
    await fs.mkdir(path.join(sourceOriginPath, ".git"), { recursive: true });
    await fs.writeFile(path.join(sourceOriginPath, ".git", "HEAD"), "ref: refs/heads/main");

    const result = await installPackageDir({
      ...updateOptions(sourceDir, targetDir),
      sourceOrigins: [{ originPath: sourceOriginPath }],
    });
    expect(result).toEqual({
      ok: false,
      error: `failed to copy plugin: source ${sourceOriginPath} overlaps the install directory ${targetDir}. Move or clone the checkout outside the install directory and retry.`,
    });
    await expectText(sourceOriginPath, "ref: refs/heads/main", ".git/HEAD");
    await expectText(targetDir, "old");
    await expect(fs.readdir(installBaseDir)).resolves.toEqual(["demo"]);
  });

  it("refuses a source that contains the staging directory before creating it", async () => {
    const { sourceDir } = await createSourceFixture();
    const targetDir = path.join(sourceDir, "state", "extensions", "demo");

    expect(await installPackageDir(updateOptions(sourceDir, targetDir))).toEqual({
      ok: false,
      error: `failed to copy plugin: source ${sourceDir} contains ${path.dirname(targetDir)}, where the install is staged. Copy the package to a separate directory outside the install tree and retry with that source path.`,
    });
    await expectMissingPath(path.join(sourceDir, "state"));
  });

  it("reinstalls from the target directory itself", async () => {
    const { targetDir } = await createFixture("case");

    expect(await installPackageDir(updateOptions(targetDir, targetDir))).toEqual({ ok: true });
    await expectText(targetDir, "old");
  });

  it("allows a dependency-only publish into node_modules inside the source", async () => {
    const { fixtureRoot } = await createSourceFixture();
    const packageDir = path.join(fixtureRoot, "plugins", "demo");
    await fs.mkdir(packageDir, { recursive: true });
    await writeManifest(packageDir);
    vi.mocked(runCommandWithTimeout).mockImplementation(async (_argv, optionsOrTimeout) => {
      const cwd = typeof optionsOrTimeout === "number" ? undefined : optionsOrTimeout.cwd;
      if (cwd === undefined) {
        throw new Error("expected package install cwd");
      }
      await fs.mkdir(path.join(cwd, "node_modules", "zod"), { recursive: true });
      return npmSuccess;
    });

    const result = await installPackageDir({
      ...updateOptions(packageDir, path.join(packageDir, "node_modules")),
      mode: "install",
      hasDeps: true,
      publishDependenciesOnly: true,
    });
    expect(result).toEqual({ ok: true });
    await expect(fs.stat(path.join(packageDir, "node_modules", "zod"))).resolves.toBeDefined();
    await expect(fs.stat(path.join(packageDir, "package.json"))).resolves.toBeDefined();
  });

  it("checks update authority before displacing the existing install", async () => {
    const { sourceDir, targetDir } = await createFixture("case");
    let backupReached = false;
    const result = await installPackageDir({
      ...updateOptions(sourceDir, targetDir),
      depsLogMessage: "unused",
      beforePersistentApply() {
        throw new Error("update authority closed");
      },
      async afterBackup() {
        backupReached = true;
        return { ok: true };
      },
    });

    expect(result).toEqual({
      ok: false,
      error: "failed to copy plugin: Error: update authority closed",
    });
    expect(backupReached).toBe(false);
    await expectText(targetDir, "old");
  });

  it("restores the original without publishing when authority closes during move preparation", async () => {
    const { installBaseDir, sourceDir, targetDir } = await createFixture("publication-authority");
    const owner = new AbortController();
    const assertPublicationAuthority = () => owner.signal.throwIfAborted();
    const paused = createDeferred();
    const release = createDeferred();
    const targetPath = normalizeComparablePath(targetDir);
    const revokedTargetContents: string[] = [];
    let stageDir = "";
    let backupDir = "";
    let pauseConsumed = false;

    const realOpendir = fs.opendir.bind(fs);
    vi.spyOn(fs, "opendir").mockImplementation(async (...args: Parameters<typeof fs.opendir>) => {
      const directory = await realOpendir(...args);
      if (!pauseConsumed && backupDir && String(args[0]) === stageDir) {
        pauseConsumed = true;
        paused.resolve();
        await release.promise;
      }
      return directory;
    });
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation((...args: Parameters<typeof fs.rename>) => {
      if (owner.signal.aborted && normalizeComparablePath(String(args[1])) === targetPath) {
        revokedTargetContents.push(
          fsSync.readFileSync(path.join(String(args[0]), "marker.txt"), "utf8"),
        );
      }
      return realRename(...args);
    });

    const installing = installPackageDir({
      ...updateOptions(sourceDir, targetDir),
      depsLogMessage: "Installing deps…",
      beforePersistentApply: assertPublicationAuthority,
      afterInstall: async (installedDir: string) => {
        assertPublicationAuthority();
        stageDir = installedDir;
        return { ok: true as const };
      },
      afterBackup: async (installedDir: string) => {
        backupDir = installedDir;
        return { ok: true as const };
      },
    });
    try {
      await Promise.race([
        paused.promise,
        installing.then(() => {
          throw new Error("install completed before staged publication paused");
        }),
      ]);
      expect(pauseConsumed).toBe(true);
      expect(backupDir).not.toBe("");
      await expectText(backupDir, "old");
      await expectMissingPath(targetDir);
      owner.abort(new Error("publication authority revoked"));
      expect(assertPublicationAuthority).toThrow("publication authority revoked");
      release.resolve();
      const result = await installing;

      expect.soft(revokedTargetContents).not.toContain("new");
      expect.soft(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("publication authority revoked");
      }
      await expectText(targetDir, "old");
      await expect(
        listMatchingDirs(installBaseDir, ".openclaw-install-stage-"),
      ).resolves.toHaveLength(0);
      await expect(listMatchingDirs(installBaseDir, ".fs-safe-move-")).resolves.toHaveLength(0);
      await expect(
        fs.readdir(path.join(installBaseDir, ".openclaw-install-backups")),
      ).resolves.toHaveLength(0);
    } finally {
      release.resolve();
      await installing;
    }
  });

  it.runIf(process.platform !== "win32").each([true, false])(
    "requires explicit package-manager hardlink allowance (allowed=%s)",
    async (allowed) => {
      const { fixtureRoot, sourceDir, targetDir } = await createFixture("case");
      await addHardlinkedFile(
        path.join(targetDir, "marker.txt"),
        path.join(fixtureRoot, "cache", "existing-marker.txt"),
      );
      if (allowed) {
        vi.mocked(runCommandWithTimeout).mockImplementation(async (_argv, optionsOrTimeout) => {
          const cwd = typeof optionsOrTimeout === "number" ? undefined : optionsOrTimeout.cwd;
          if (cwd === undefined) {
            throw new Error("expected staged package install cwd");
          }
          const depFile = path.join(cwd, "node_modules", "demo-dep", "index.js");
          await fs.mkdir(path.dirname(depFile), { recursive: true });
          await fs.writeFile(depFile, "module.exports = 1;\n", "utf8");
          await addHardlinkedFile(depFile, path.join(fixtureRoot, "cache", "staged-dep.js"));
          return npmSuccess;
        });
      } else {
        vi.mocked(runCommandWithTimeout).mockResolvedValue(npmSuccess);
      }
      const result = await installPackageDir({
        ...updateOptions(sourceDir, targetDir),
        hasDeps: true,
        ...(allowed ? { sourceHardlinks: "package-manager" as const } : {}),
        depsLogMessage: "Installing deps…",
      });
      if (allowed) {
        expect(result).toEqual({ ok: true });
        await expectText(targetDir, "new");
        await expect(
          fs.lstat(path.join(targetDir, "node_modules", "demo-dep", "index.js")),
        ).resolves.toMatchObject({ nlink: 2 });
      } else {
        expect(result).toMatchObject({
          ok: false,
          error: expect.stringContaining("Refusing to move hardlinked file"),
        });
        await expectText(targetDir, "old");
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "keeps hardlinked staged installs rejected for dependency-free publishes",
    async () => {
      const { fixtureRoot, sourceDir, targetDir } = await createSourceFixture();
      await fs.writeFile(path.join(sourceDir, "marker.txt"), "new");

      const result = await installPackageDir({
        ...updateOptions(sourceDir, targetDir),
        mode: "install",
        depsLogMessage: "Installing deps…",
        afterCopy: async (installedDir) => {
          await addHardlinkedFile(
            path.join(installedDir, "marker.txt"),
            path.join(fixtureRoot, "cache", "staged-marker.txt"),
          );
        },
      });

      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining("Refusing to move hardlinked file"),
      });
      await expectMissingPath(path.join(targetDir, "marker.txt"));
    },
  );

  it.each([false, true])(
    "preserves outside paths when the base changes (backup cleanup=%s)",
    async (cleanup) => {
      await fixtureRootTracker.setup();
      const fixtureRoot = await fixtureRootTracker.make("case");
      const {
        installBaseDir,
        outsideInstallRoot,
        preservedInstallRoot,
        sourceDir,
        targetDir,
        rebind,
      } = await createReboundInstallFixture(fixtureRoot, cleanup);
      const warnings: string[] = [];
      let rebound = false;
      let statCalls = 0;
      if (cleanup) {
        const installBasePath = normalizeComparablePath(installBaseDir);
        const realStat = fs.stat.bind(fs);
        vi.spyOn(fs, "stat").mockImplementation(async (...args: Parameters<typeof fs.stat>) => {
          if (normalizeComparablePath(String(args[0])) === installBasePath && ++statCalls === 3) {
            await rebind();
          }
          return realStat(...args);
        });
      }
      const result = await installPackageDir({
        ...updateOptions(sourceDir, targetDir),
        mode: cleanup ? "update" : "install",
        depsLogMessage: "Installing deps…",
        logger: { warn: (message) => warnings.push(message) },
        afterInstall: cleanup
          ? undefined
          : async (installedDir) => {
              await expectText(installedDir, "new");
              await rebind();
              rebound = true;
              return { ok: true };
            },
      });
      if (cleanup) {
        expect(result).toEqual({ ok: true });
        expect(statCalls).toBe(3);
        expect(warnings).toContain(
          "Install base directory changed before backup cleanup; leaving backup in place.",
        );
        await expect(
          fs.readdir(path.join(preservedInstallRoot, ".openclaw-install-backups")),
        ).resolves.toHaveLength(1);
      } else {
        expect(rebound).toBe(true);
        expect((await fs.lstat(installBaseDir)).isSymbolicLink()).toBe(true);
        expect(result).toEqual({
          ok: false,
          error: "failed to copy plugin: Error: install base directory changed during install",
        });
        expect(warnings).toContain(
          "Install base directory changed during install; aborting staged publish.",
        );
        await expect(fs.readdir(outsideInstallRoot)).resolves.toEqual([]);
      }
      await expectMissingPath(path.join(outsideInstallRoot, "demo", "marker.txt"));
    },
  );

  it("stages a host-package junction without Windows symbolic-link privileges", async () => {
    const { fixtureRoot, sourceDir, targetDir } = await createSourceFixture();
    const hostRoot = path.join(fixtureRoot, "host");
    const link = path.join(sourceDir, "node_modules", "openclaw");
    await fs.mkdir(hostRoot);
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(hostRoot, link, "junction");
    const denied = () =>
      Object.assign(new Error("Symbolic-link privilege is unavailable"), { code: "EPERM" });
    const hostPlatform = process.platform;
    const platform = vi.spyOn(process, "platform", "get");
    const copy = fs.cp.bind(fs);
    vi.spyOn(fs, "cp").mockImplementation(async (source, destination, options) => {
      platform.mockReturnValue("win32");
      try {
        return await copy(source, destination, {
          ...options,
          filter: async (sourceEntry, destinationEntry) => {
            if (options?.filter && !(await options.filter(sourceEntry, destinationEntry))) {
              return false;
            }
            if ((await fs.lstat(sourceEntry)).isSymbolicLink()) {
              throw denied();
            }
            return true;
          },
        });
      } finally {
        platform.mockReturnValue(hostPlatform);
      }
    });
    const symlink = fsSync.symlinkSync.bind(fsSync);
    vi.spyOn(fsSync, "symlinkSync").mockImplementation((target, destination, type) => {
      if (type !== "junction") {
        throw denied();
      }
      symlink(target, destination, type);
    });

    const result = await installPackageDir({
      ...updateOptions(sourceDir, targetDir),
      mode: "install",
    });

    expect(result).toEqual({ ok: true });
    const installed = path.join(targetDir, "node_modules", "openclaw");
    expect((await fs.lstat(installed)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(installed)).toBe(await fs.realpath(hostRoot));
  });

  it("hides the staged project .npmrc while npm install runs and restores it afterward", async () => {
    const { sourceDir, targetDir, options } = await createNpmFixture();
    const npmrcContent = "git=calc.exe\n";
    await fs.writeFile(path.join(sourceDir, ".npmrc"), npmrcContent, "utf-8");

    vi.mocked(runCommandWithTimeout).mockImplementation(async (_argv, optionsOrTimeout) => {
      const cwd = typeof optionsOrTimeout === "number" ? undefined : optionsOrTimeout.cwd;
      if (cwd === undefined) {
        throw new Error("expected package install cwd");
      }
      await expectMissingPath(path.join(cwd, ".npmrc"));
      await expect(
        listMatchingEntries(cwd, ".openclaw-install-hidden-npmrc-"),
      ).resolves.toHaveLength(1);
      return npmSuccess;
    });

    expect(await installPackageDir(options)).toEqual({ ok: true });
    await expectText(targetDir, npmrcContent, ".npmrc");
    await expect(
      listMatchingEntries(targetDir, ".openclaw-install-hidden-npmrc-"),
    ).resolves.toHaveLength(0);
  });

  it("forces dependency installs to stay project-local when npm global config leaks in", async () => {
    const { fixtureRoot, options: installOptions } = await createNpmFixture();

    vi.stubEnv("NPM_CONFIG_GLOBAL", "true");
    vi.stubEnv("npm_config_global", "true");
    vi.stubEnv("NPM_CONFIG_LOCATION", "global");
    vi.stubEnv("npm_config_location", "global");
    vi.stubEnv("NPM_CONFIG_PREFIX", path.join(fixtureRoot, "global-prefix-uppercase"));
    vi.stubEnv("npm_config_prefix", path.join(fixtureRoot, "global-prefix"));
    vi.mocked(runCommandWithTimeout).mockResolvedValue(npmSuccess);

    expect(await installPackageDir(installOptions)).toEqual({ ok: true });
    const expectedArgv = expectedNpmCommand([
      "install",
      "--omit=dev",
      "--loglevel=error",
      "--ignore-scripts",
      "--workspaces=false",
    ]);
    const call = vi
      .mocked(runCommandWithTimeout)
      .mock.calls.toReversed()
      .find(
        ([argv, options]) =>
          JSON.stringify(argv) === JSON.stringify(expectedArgv) &&
          typeof options !== "number" &&
          options.env?.npm_config_global === "false",
      );
    const options = call?.[1];
    if (!options || typeof options === "number") {
      throw new Error("Expected project-local npm install call");
    }
    const env = options.env ?? {};
    expect(env).toMatchObject({
      npm_config_global: "false",
      npm_config_location: "project",
      npm_config_package_lock: "false",
      npm_config_save: "false",
    });
    expect("NPM_CONFIG_GLOBAL" in env).toBe(false);
    expect("NPM_CONFIG_LOCATION" in env).toBe(false);
    expect("NPM_CONFIG_PREFIX" in env).toBe(false);
    expect("npm_config_prefix" in env).toBe(false);
  });

  it.each(["exit", "throw"] as const)(
    "restores manifest bytes before cleanup and preserves the old install on npm %s failure",
    async (failure) => {
      const { sourceDir, targetDir, options } = await createNpmFixture({
        dependencies: { bad: "workspace:^" },
        devDependencies: { openclaw: "2026.6.1" },
      });

      const originalManifest = await fs.readFile(path.join(sourceDir, "package.json"));
      const oldManifest = '{"name":"demo-plugin","version":"0.9.0"}\n';
      await fs.mkdir(targetDir, { recursive: true });
      await fs.writeFile(path.join(targetDir, "package.json"), oldManifest);
      let stagedDir = "";
      let restoredBeforeCleanup = false;
      const realRm = fs.rm.bind(fs);
      vi.spyOn(fs, "rm").mockImplementation(async (...args: Parameters<typeof fs.rm>) => {
        if (String(args[0]) === stagedDir) {
          expect(await fs.readFile(path.join(stagedDir, "package.json"))).toEqual(originalManifest);
          restoredBeforeCleanup = true;
        }
        return await realRm(...args);
      });

      vi.mocked(runCommandWithTimeout).mockResolvedValue({
        ...npmSuccess,
        stderr:
          'npm error code EUNSUPPORTEDPROTOCOL\nnpm error Unsupported URL Type "workspace:": workspace:^\n',
        code: 1,
      });

      if (failure === "throw") {
        vi.mocked(runCommandWithTimeout).mockRejectedValue(new Error("npm transport failed"));
      }
      const result = await installPackageDir(
        requestDeferredPackageDirInstall({
          ...options,
          mode: "update",
          omitOpenClawHostDependency: true,
          afterCopy: (dir: string) => {
            stagedDir = dir;
          },
        }),
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("npm install failed:");
        expect(result.error).toContain(
          failure === "exit" ? "EUNSUPPORTEDPROTOCOL" : "npm transport failed",
        );
      }
      expect(restoredBeforeCleanup).toBe(true);
      await expectText(targetDir, oldManifest, "package.json");
      await expect(fs.readFile(path.join(sourceDir, "package.json"))).resolves.toEqual(
        originalManifest,
      );
      await expectMissingPath(stagedDir);
    },
  );

  it("does not let a closed installer roll back under a successor's live lease", async () => {
    const { fixtureRoot, sourceDir, targetDir } = await createFixture("closed-installer");
    const leaseOptions = {
      path: path.join(fixtureRoot, "leases.sqlite"),
      leaseMs: 300_000,
      waitMs: 0,
    };
    const installOptions = updateOptions(sourceDir, targetDir);
    let originalBackup = "";

    try {
      const original = await withPluginLifecycleLease(leaseOptions, async (lease) => {
        const assertOwned = lease.assertOwned;
        const result = await installPackageDir(
          copyPackageDirInstallTransactionRequest(
            requestDeferredPackageDirInstall({}, assertOwned),
            {
              ...installOptions,
              afterBackup: async (backupDir: string) => {
                originalBackup = backupDir;
                return { ok: true as const };
              },
            },
          ),
        );
        expect(result.ok).toBe(true);
        const transaction = resolvePackageDirInstallTransaction(result);
        if (!transaction) {
          throw new Error("Expected a retained package transaction");
        }
        return { transaction, assertOwned };
      });
      expect(original.assertOwned).toThrow();
      await fs.writeFile(path.join(sourceDir, "marker.txt"), "successor");

      await withPluginLifecycleLease(leaseOptions, async (lease) => {
        await expect.soft(original.transaction.rollback()).rejects.toThrow();
        await expectText(targetDir, "new");
        expect((await installPackageDir(installOptions)).ok).toBe(true);
        lease.assertOwned();
        await expect.soft(original.transaction.rollback()).rejects.toThrow();
        await expectText(targetDir, "successor");
        await expectText(originalBackup, "old");
      });
    } finally {
      await closeOpenClawStateDatabaseByPathAsync(leaseOptions.path);
    }
  });
});
