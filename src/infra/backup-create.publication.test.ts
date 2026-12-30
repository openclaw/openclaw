import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi, afterEach, describe } from "vitest";
import { backupCreateCommand } from "../commands/backup.js";
import { createTestRuntime } from "../commands/test-runtime-config-helpers.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createVerifiedBackup,
  expectAbsent,
  isolateBackupScratch,
  restoreBackup,
  withBackupFixture,
} from "./backup-create-family.test-support.js";
import { createBackupArchive } from "./backup-create.js";
import { listArchiveEntryDetails } from "./backup-create.test-support.js";
import {
  createBackupScratchDirectory,
  finishBackupScratch,
  maintainBackupScratch,
} from "./backup-scratch.js";
import * as directoryDurability from "./directory-durability.js";
import * as fsSafe from "./fs-safe.js";
import * as privateDirs from "./sqlite-private-directory.js";
import {
  UPDATE_CAPTURE_PRIVACY_MARKER,
  UPDATE_CAPTURE_PRIVACY_MARKER_CONTENT,
} from "./update-capture-privacy-marker.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("reclaims an interrupted archive's scratch on the next backup run", async () => {
  await withBackupFixture({ prefix: "backup-scratch-next-run-" }, async (state) => {
    await isolateBackupScratch(state);
    const scratchRoot = state.path("scratch");
    const stale = await createBackupScratchDirectory(scratchRoot);
    const live = await createBackupScratchDirectory(scratchRoot);
    stale.release();
    try {
      await fs.writeFile(path.join(stale.directory, "config-0"), "abandoned");
      await fs.writeFile(path.join(live.directory, "config-0"), "active");
      const result = await createBackupArchive({
        output: state.path("backup.tar.gz"),
        onlyConfig: true,
      });
      expect(result.warnings ?? []).toEqual([]);
      await expect(fs.readdir(scratchRoot)).resolves.toEqual([path.basename(live.directory)]);
      await expect(fs.readFile(path.join(live.directory, "config-0"), "utf8")).resolves.toBe(
        "active",
      );
    } finally {
      await finishBackupScratch(live);
    }
  });
});

it("publishes a backup when concurrent repair takes custody of its first scratch", async () => {
  await withBackupFixture({ prefix: "backup-scratch-concurrent-repair-" }, async (state) => {
    await isolateBackupScratch(state);
    const scratchRoot = await fs.realpath(state.path("scratch"));
    const created = createDeferredCore<string>();
    const resumeCreator = createDeferredCore();
    const repairing = createDeferredCore();
    const resumeRepair = createDeferredCore();
    const createDirectory = privateDirs.createPrivateSqliteTempDirectory;
    vi.spyOn(privateDirs, "createPrivateSqliteTempDirectory").mockImplementationOnce(
      async (...args) => {
        const directory = await createDirectory(...args);
        created.resolve(directory);
        await resumeCreator.promise;
        return directory;
      },
    );
    const archivePath = state.path("backup.tar.gz");
    const backup = createBackupArchive({ output: archivePath, onlyConfig: true, verify: true });
    let repair: ReturnType<typeof maintainBackupScratch> | undefined;
    try {
      const first = await Promise.race([
        created.promise,
        backup.then(() => {
          throw new Error("Backup finished without allocating scratch");
        }),
      ]);
      const root = fsSafe.root;
      let paused = false;
      vi.spyOn(fsSafe, "root").mockImplementation(async (...args) => {
        if (args[0] === first && !paused) {
          paused = true;
          repairing.resolve();
          await resumeRepair.promise;
        }
        return root(...args);
      });
      repair = maintainBackupScratch({ roots: [scratchRoot], repair: true });
      await Promise.race([
        repairing.promise,
        repair.then(() => {
          throw new Error("Repair finished without acquiring scratch");
        }),
      ]);
      resumeCreator.resolve();
      await expect(backup).resolves.toMatchObject({ archivePath });
      await expect(fs.stat(archivePath)).resolves.toMatchObject({ size: expect.any(Number) });
      await expect(fs.readdir(scratchRoot)).resolves.toEqual([path.basename(first)]);
      resumeRepair.resolve();
      await expect(repair).resolves.toMatchObject({ reclaimed: [first], warnings: [] });
      await expect(fs.readdir(scratchRoot)).resolves.toEqual([]);
    } finally {
      resumeCreator.resolve();
      resumeRepair.resolve();
      await Promise.allSettled([backup, repair]);
    }
  });
});

it("records failed scratch cleanup without failing the published backup", async () => {
  await withBackupFixture({ prefix: "backup-scratch-cleanup-" }, async (state) => {
    await isolateBackupScratch(state);
    const scratchRoot = state.path("scratch");
    const remove = fs.rmdir.bind(fs);
    const removal = vi.spyOn(fs, "rmdir").mockImplementation(async (target) => {
      if (path.dirname(String(target)) === scratchRoot) {
        throw Object.assign(new Error("synthetic cleanup denied"), { code: "EACCES" });
      }
      return remove(target);
    });
    const log = vi.fn();
    const result = await createBackupArchive({
      output: state.path("backup.tar.gz"),
      onlyConfig: true,
      log,
    });
    const [scratch] = await fs.readdir(scratchRoot);
    expect(scratch).toMatch(/^openclaw-backup-/u);
    const warning = expect.stringContaining(path.join(scratchRoot, scratch!));
    expect(result.warnings).toEqual(expect.arrayContaining([warning]));
    expect(log).toHaveBeenCalledWith(warning);
    await expect(fs.stat(result.archivePath)).resolves.toMatchObject({
      size: expect.any(Number),
    });
    await expect(fs.stat(path.join(scratchRoot, scratch!, "owner.sqlite"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    removal.mockRestore();
    const repaired = await maintainBackupScratch({ roots: [scratchRoot], repair: true });
    expect(repaired.reclaimed).toEqual([path.join(scratchRoot, scratch!)]);
    await expect(fs.readdir(scratchRoot)).resolves.toEqual([]);
  });
});

it.each(["EPERM", "EXDEV"])("fails closed without hard-link support (%s)", async (code) => {
  const publicationSpy = vi
    .spyOn(directoryDurability, "publishFileExclusive")
    .mockRejectedValue(Object.assign(new Error("hard links unsupported"), { code }));
  await withBackupFixture({ prefix: "openclaw-backup-no-hardlinks-" }, async (state) => {
    const outputDir = state.path("backups");
    await fs.mkdir(outputDir, { recursive: true });

    await expect(
      createBackupArchive({
        output: outputDir,
        includeWorkspace: false,
        nowMs: Date.UTC(2026, 4, 9, 12, 0, 0),
      }),
    ).rejects.toThrow(/requires hard-link support/iu);
    expect(publicationSpy).toHaveBeenCalledWith(
      expect.objectContaining({ strategy: "link-required" }),
    );
    await expect(fs.readdir(outputDir)).resolves.toEqual([]);
  });
});

describe("backup traversal", () => {
  const rawName = (dir: string, suffix = "", stem = "caf") =>
    Buffer.concat([Buffer.from(path.join(dir, stem)), Buffer.of(0xe9), Buffer.from(suffix)]);

  it.runIf(process.platform === "linux")(
    "refuses to publish a backup that would omit a non-UTF-8 directory",
    async () => {
      await withBackupFixture({ layout: "split" }, async (state) => {
        await state.writeConfig({
          agents: { entries: { main: { workspace: state.workspaceDir } } },
        });
        const directory = rawName(state.workspaceDir);
        await fs.mkdir(directory);
        await fs.writeFile(Buffer.concat([directory, Buffer.from("/keep.txt")]), "keep");

        await expect(createVerifiedBackup(state, { includeWorkspace: true })).rejects.toThrow(
          /invalid UTF-8.*636166e9/u,
        );
        await expectAbsent(state.path("backup.tar.gz"));
      });
    },
  );

  it.runIf(process.platform === "linux").each(["present", "dangling", "linked parent"])(
    "omits only the workspace linked to a non-UTF-8 path (%s)",
    async (link) => {
      await withBackupFixture({}, async (state) => {
        const workspace = rawName(state.stateDir);
        const parent = link === "linked parent" ? state.path("parent") : state.root;
        if (link === "linked parent") {
          await fs.symlink(state.stateDir, parent);
        }
        const alias = path.join(parent, "workspace-link");
        if (link !== "dangling") {
          await fs.mkdir(workspace);
          await fs.writeFile(rawName(state.stateDir, "/workspace-only.txt"), "omit");
        }
        await fs.symlink(workspace, alias);
        await fs.mkdir(workspace.toString());
        await fs.writeFile(path.join(workspace.toString(), "keep.txt"), "keep");
        await state.writeConfig({ agents: { entries: { main: { workspace: alias } } } });

        const result = await createVerifiedBackup(state, { includeWorkspace: false });
        const entries = await listArchiveEntryDetails(result.archivePath);
        expect(entries.some((entry) => entry.path.endsWith("/caf\uFFFD/keep.txt"))).toBe(true);
        expect(entries.some((entry) => entry.path.endsWith("/workspace-only.txt"))).toBe(false);
        expect(entries.some((entry) => entry.path.endsWith("/workspace-link"))).toBe(false);
      });
    },
  );

  it.runIf(process.platform === "linux")(
    "refuses to substitute a different folder for an included non-UTF-8 workspace target",
    async () => {
      await withBackupFixture({}, async (state) => {
        const workspace = rawName(state.root);
        const alias = state.path("workspace-link");
        await fs.mkdir(workspace);
        await fs.symlink(workspace, alias);
        await fs.mkdir(workspace.toString());
        await fs.writeFile(path.join(workspace.toString(), "wrong.txt"), "wrong");
        await state.writeConfig({ agents: { entries: { main: { workspace: alias } } } });

        await expect(createVerifiedBackup(state, { includeWorkspace: true })).rejects.toThrow(
          /workspace-link.*invalid UTF-8/u,
        );
        await expectAbsent(state.path("backup.tar.gz"));
      });
    },
  );

  it.runIf(process.platform === "linux")(
    "checks a configured OAuth directory before treating it as covered by state",
    async () => {
      await withBackupFixture({}, async (state) => {
        const excluded = state.statePath("plugin-skills");
        const alias = state.path("oauth-parent");
        await state.writeConfig({});
        await fs.mkdir(excluded, { recursive: true });
        await fs.mkdir(rawName(excluded));
        await fs.mkdir(rawName(excluded, "/oauth"));
        await fs.writeFile(rawName(excluded, "/oauth/sample.json"), "{}");
        await fs.symlink(rawName(excluded), alias);
        vi.stubEnv("OPENCLAW_OAUTH_DIR", path.join(alias, "oauth"));

        await expect(createVerifiedBackup(state)).rejects.toThrow(
          /oauth-parent.*invalid UTF-8.*Rename .*Update any affected links.*same data/u,
        );
        await expectAbsent(state.path("backup.tar.gz"));
        await expect(createVerifiedBackup(state, { onlyConfig: true })).resolves.toMatchObject({
          verified: true,
        });

        const renamed = path.join(excluded, "cafe");
        await fs.rename(rawName(excluded), renamed);
        await fs.unlink(alias);
        await fs.symlink(renamed, alias);
        const retry = await createVerifiedBackup(state, { output: state.path("retry.tar.gz") });
        const entries = await listArchiveEntryDetails(retry.archivePath);
        expect(entries.some((entry) => entry.path.endsWith("/oauth/sample.json"))).toBe(true);
      });
    },
  );

  it.runIf(process.platform === "linux")(
    "refuses a config-only backup that would read the wrong file through a link",
    async () => {
      await withBackupFixture({}, async (state) => {
        const config = rawName(state.root);
        const alias = state.path("selected.json");
        await fs.writeFile(config, '{"agents":{}}');
        await fs.writeFile(config.toString(), "{}");
        await fs.symlink(config, alias);
        vi.stubEnv("OPENCLAW_CONFIG_PATH", alias);

        await expect(createVerifiedBackup(state, { onlyConfig: true })).rejects.toThrow(
          /selected\.json.*invalid UTF-8/u,
        );
        await expectAbsent(state.path("backup.tar.gz"));
      });
    },
  );

  it.runIf(process.platform === "linux").each(["present", "dangling"])(
    "does not substitute a UTF-8 sibling for a custom agent link (%s)",
    async (link) => {
      await withBackupFixture({}, async (state) => {
        const agent = rawName(state.root);
        const alias = state.path("custom-agent");
        if (link === "present") {
          await fs.mkdir(agent);
        }
        await fs.mkdir(agent.toString());
        await fs.writeFile(path.join(agent.toString(), "wrong.txt"), "wrong");
        await fs.symlink(agent, alias);
        await state.writeConfig({ agents: { entries: { main: { agentDir: alias } } } });

        const backup = createVerifiedBackup(state);
        if (link === "present") {
          await expect(backup).rejects.toThrow(/custom-agent.*invalid UTF-8/u);
          await expectAbsent(state.path("backup.tar.gz"));
        } else {
          const entries = await listArchiveEntryDetails((await backup).archivePath);
          expect(entries.some((entry) => entry.path.endsWith("/wrong.txt"))).toBe(false);
        }
      });
    },
  );

  it.runIf(process.platform === "linux")(
    "skips a non-UTF-8 temporary file without confusing it with a protected config",
    async () => {
      await withBackupFixture({}, async (state) => {
        const config = state.statePath("caf\uFFFD.tmp.123");
        await fs.writeFile(config, "{}");
        vi.stubEnv("OPENCLAW_CONFIG_PATH", config);
        await fs.writeFile(rawName(state.stateDir, ".tmp.123"), "temporary");

        const result = await createVerifiedBackup(state);
        expect(result.verified).toBe(true);
        expect(result.skipped).toContainEqual(
          expect.objectContaining({
            sourcePath: config,
            filenameHex: "636166e92e746d702e313233",
            displayPath: `[filename hex: 636166e92e746d702e313233] ${config}`,
            reason: "volatile",
          }),
        );
        const entries = await listArchiveEntryDetails(result.archivePath);
        expect(entries.some((entry) => entry.path.endsWith("/caf\uFFFD.tmp.123"))).toBe(true);
      });
    },
  );

  it.runIf(process.platform === "linux")(
    "keeps package files outside SQLite exclusions even with a protected sibling",
    async () => {
      await withBackupFixture({}, async (state) => {
        const dir = state.statePath("manual", "node_modules");
        await fs.mkdir(dir, { recursive: true });
        const file = rawName(dir, ".sqlite.generation-lock.sqlite");
        await fs.writeFile(file, "keep");
        await fs.writeFile(file.toString(), "{}");
        vi.stubEnv("OPENCLAW_CONFIG_PATH", file.toString());
        await expect(createVerifiedBackup(state)).rejects.toThrow(/invalid UTF-8.*636166e9/u);
        await expectAbsent(state.path("backup.tar.gz"));
      });
    },
  );

  it.runIf(process.platform === "linux")(
    "checks metadata and capture markers at the original non-UTF-8 path",
    async () => {
      await withBackupFixture({}, async (state) => {
        const metadata = rawName(state.stateDir, ".sqlite", "._caf");
        await fs.writeFile(metadata, Buffer.of(0, 5, 22, 7));
        const capture = rawName(state.stateDir);
        await fs.mkdir(capture);
        await fs.writeFile(
          rawName(state.stateDir, "/" + UPDATE_CAPTURE_PRIVACY_MARKER),
          UPDATE_CAPTURE_PRIVACY_MARKER_CONTENT,
        );
        await fs.writeFile(capture.toString(), "keep");
        const result = await createVerifiedBackup(state);
        const entries = await listArchiveEntryDetails(result.archivePath);
        expect(entries.some((entry) => entry.path.endsWith("/caf\uFFFD"))).toBe(true);
      });
    },
  );

  it.runIf(process.platform === "linux")(
    "retains the vanished non-UTF-8 entry warning when its UTF-8 sibling survives",
    async () => {
      await withBackupFixture({}, async (state) => {
        const file = rawName(state.stateDir, ".txt");
        await fs.writeFile(file, "temporary");
        await fs.writeFile(file.toString(), "keep");
        const lstat = fs.lstat;
        vi.spyOn(fs, "lstat").mockImplementation((...args) => {
          if (Buffer.isBuffer(args[0]) && file.equals(args[0])) {
            fsSync.rmSync(file, { force: true });
          }
          return lstat(...args);
        });
        const result = await createVerifiedBackup(state);
        expect(result.skipped).toContainEqual(
          expect.objectContaining({
            sourcePath: file.toString(),
            filenameHex: "636166e92e747874",
            reason: "vanished",
          }),
        );
        expect(result.warnings).toContainEqual(
          expect.stringMatching(/Skipped vanished entry.*636166e92e747874/u),
        );
        const entries = await listArchiveEntryDetails(result.archivePath);
        expect(entries.some((entry) => entry.path.endsWith("/caf\uFFFD.txt"))).toBe(true);
      });
    },
  );

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "backs up the config despite an unrelated dangling capture link with a non-UTF-8 target",
    async () => {
      await withBackupFixture({}, async (state) => {
        await state.writeConfig({});
        await fs.symlink(rawName(state.root), `${state.stateDir}.update-captures`);
        const result = await createVerifiedBackup(state, { onlyConfig: true });
        expect(result.verified).toBe(true);
        expect(result.onlyConfig).toBe(true);
      });
    },
  );

  it.runIf(process.platform === "linux")(
    "excludes a link to a marked non-UTF-8 directory without excluding its UTF-8 sibling",
    async () => {
      await withBackupFixture({}, async (state) => {
        const target = rawName(state.root);
        await fs.mkdir(target);
        await fs.writeFile(
          rawName(state.root, "/" + UPDATE_CAPTURE_PRIVACY_MARKER),
          UPDATE_CAPTURE_PRIVACY_MARKER_CONTENT,
        );
        await fs.mkdir(target.toString());
        await fs.symlink(target, state.statePath("private-link"));
        await fs.symlink(target.toString(), state.statePath("ordinary-link"));
        const rawLink = rawName(state.stateDir);
        await fs.symlink(target, rawLink);
        await fs.writeFile(rawLink.toString(), "keep");

        const result = await createVerifiedBackup(state);
        const entries = await listArchiveEntryDetails(result.archivePath);
        expect(entries.some((entry) => entry.path.endsWith("/private-link"))).toBe(false);
        expect(entries.some((entry) => entry.path.endsWith("/ordinary-link"))).toBe(true);
        expect(entries.some((entry) => entry.path.endsWith("/caf\uFFFD"))).toBe(true);
      });
    },
  );

  it.runIf(process.platform === "linux")(
    "excludes the unmarked non-UTF-8 target of the configured capture root",
    async () => {
      await withBackupFixture({}, async (state) => {
        const target = rawName(state.stateDir);
        await fs.mkdir(target);
        await fs.writeFile(rawName(state.stateDir, "/private.txt"), "private");
        await fs.symlink(target, `${state.stateDir}.update-captures`);
        await fs.writeFile(target.toString(), "keep");

        const result = await createVerifiedBackup(state);
        const entries = await listArchiveEntryDetails(result.archivePath);
        expect(entries.some((entry) => entry.path.endsWith("/private.txt"))).toBe(false);
        expect(entries.some((entry) => entry.path.endsWith("/caf\uFFFD"))).toBe(true);
      });
    },
  );

  it.runIf(process.platform === "linux")(
    "skips an unmanaged non-UTF-8 SQLite link loop but keeps its UTF-8 sibling",
    async () => {
      await withBackupFixture({}, async (state) => {
        const loop = rawName(state.stateDir, ".sqlite");
        await fs.symlink(loop, loop);
        await fs.writeFile(loop.toString(), "keep");

        const result = await createVerifiedBackup(state);
        expect(result.warnings).toContainEqual(
          expect.stringMatching(
            /Skipped unresolvable opaque SQLite link: .*636166e92e73716c697465/u,
          ),
        );
        const entries = await listArchiveEntryDetails(result.archivePath);
        expect(entries.some((entry) => entry.path.endsWith("/caf\uFFFD.sqlite"))).toBe(true);
      });
    },
  );

  it.runIf(process.platform === "linux")(
    "does not skip an included non-UTF-8 SQLite link because its UTF-8 sibling loops",
    async () => {
      await withBackupFixture({}, async (state) => {
        const link = rawName(state.stateDir, ".sqlite");
        await fs.symlink(link.toString(), link.toString());
        await fs.writeFile(state.statePath("keep.txt"), "keep");
        await fs.symlink("keep.txt", link);

        await expect(createVerifiedBackup(state)).rejects.toThrow(/invalid UTF-8.*636166e9/u);
        await expectAbsent(state.path("backup.tar.gz"));
      });
    },
  );

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "refuses publication when a transient SQLite link points to an invalid capture marker",
    async () => {
      await withBackupFixture({}, async (state) => {
        const moved = state.path("moved");
        await fs.mkdir(moved);
        await fs.writeFile(path.join(moved, UPDATE_CAPTURE_PRIVACY_MARKER), "invalid");
        await fs.symlink(moved, state.statePath("index.sqlite.generation-lock.sqlite"));

        await expect(createVerifiedBackup(state)).rejects.toThrow(/private update capture marker/i);
        await expectAbsent(state.path("backup.tar.gz"));
      });
    },
  );

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "rejects an invalid link target even when its decoded name points to a private capture",
    async () => {
      await withBackupFixture({}, async (state) => {
        await state.writeConfig({});
        const target = Buffer.concat([Buffer.from("caf"), Buffer.of(0xe9)]);
        await fs.mkdir(state.statePath(target.toString()));
        await fs.writeFile(
          state.statePath(target.toString(), UPDATE_CAPTURE_PRIVACY_MARKER),
          UPDATE_CAPTURE_PRIVACY_MARKER_CONTENT,
        );
        await fs.symlink(target, path.join(state.stateDir, "shortcut"));

        await expect(createVerifiedBackup(state)).rejects.toThrow(/shortcut.*invalid UTF-8/u);
        await expectAbsent(state.path("backup.tar.gz"));
      });
    },
  );

  it.each(["lstat", "open"] as const)(
    "records a file vanishing before %s and restores survivors",
    async (operation) => {
      await withBackupFixture({ layout: "split" }, async (state) => {
        await state.writeConfig({
          agents: { entries: { main: { workspace: state.workspaceDir } } },
        });
        const vanished = path.join(state.workspaceDir, "racing.json");
        const survivor = path.join(state.workspaceDir, "keep.txt");
        await fs.writeFile(vanished, "temporary contents");
        await fs.writeFile(survivor, "durable contents");
        let removed = false;
        const remove = (target: unknown) => {
          if (target === vanished && !removed) {
            fsSync.unlinkSync(vanished);
            removed = true;
          }
        };
        if (operation === "lstat") {
          const callbackLstat = fsSync.lstat;
          vi.spyOn(fsSync, "lstat").mockImplementation((...args) => {
            remove(args[0]);
            return callbackLstat(...args);
          });
          const original = fs.lstat;
          vi.spyOn(fs, "lstat").mockImplementation((...args) => {
            remove(args[0]);
            return original(...args);
          });
        } else {
          const callbackOpen = fsSync.open;
          vi.spyOn(fsSync, "open").mockImplementation((...args) => {
            remove(args[0]);
            return callbackOpen(...args);
          });
          const original = fs.open;
          vi.spyOn(fs, "open").mockImplementation((...args) => {
            remove(args[0]);
            return original(...args);
          });
        }
        const runtime = createTestRuntime();
        const result = await createVerifiedBackup(state, { includeWorkspace: true }, runtime);
        expect(removed).toBe(true);
        expect(result.skipped).toContainEqual(
          expect.objectContaining({ sourcePath: vanished, reason: "vanished" }),
        );
        expect(result.warnings).toContain(`Skipped vanished entry (ENOENT): ${vanished}`);
        expect(runtime.log).toHaveBeenCalledWith(
          expect.stringContaining(`Skipped vanished entry (ENOENT): ${vanished}`),
        );
        const entries = await listArchiveEntryDetails(result.archivePath);
        expect(entries.some((entry) => entry.path.endsWith("/racing.json"))).toBe(false);
        const keep = entries.find((entry) => entry.path.endsWith("/keep.txt"));
        expect(keep).toBeDefined();
        const restored = await restoreBackup(state, result, runtime);
        expect(await fs.readFile(path.join(restored.targetPath, keep!.path), "utf8")).toBe(
          "durable contents",
        );
      });
    },
  );

  it("backs up a second workspace and preserves its dangling absolute link", async () => {
    await withBackupFixture({ layout: "split" }, async (state) => {
      const second = state.path("second-workspace");
      await fs.mkdir(second);
      await state.writeConfig({
        agents: {
          entries: { main: { workspace: state.workspaceDir }, second: { workspace: second } },
        },
      });
      await fs.writeFile(path.join(second, "keep.txt"), "keep.txt");
      const dangling = state.path("missing-target");
      const sourceLink = path.join(second, "dangling-link");
      await fs.symlink(dangling, sourceLink, process.platform === "win32" ? "junction" : "file");
      const linkpath = (await fs.readlink(sourceLink)).replaceAll(path.sep, "/");
      const result = await createVerifiedBackup(state, { includeWorkspace: true, json: true });
      const entries = await listArchiveEntryDetails(result.archivePath);
      expect(entries.some((entry) => entry.path.endsWith("/second-workspace/keep.txt"))).toBe(true);
      const link = entries.find((entry) => entry.path.endsWith("/second-workspace/dangling-link"));
      expect(link).toMatchObject({ type: "SymbolicLink", linkpath });
      expect(result.externalSymbolicLinks).toContainEqual({
        entryPath: link!.path,
        linkpath,
      });
    });
  });

  it.each([
    "replace-before-open",
    "unlink-after-open",
    ...(fsSync.constants.O_NOFOLLOW ? ["replace-around-open" as const] : []),
  ] as const)("archives a complete regular file through %s", async (mutation) => {
    await withBackupFixture({ layout: "split" }, async (state) => {
      await isolateBackupScratch(state);
      await state.writeConfig({ agents: { entries: { main: { workspace: state.workspaceDir } } } });
      const source = path.join(state.workspaceDir, "current.txt");
      const replacement = state.path("replacement");
      await fs.writeFile(source, "before");
      await fs.writeFile(replacement, "after");
      const open = fs.open;
      let mutated = false;
      vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        if (args[0] !== source || mutated) {
          return await open(...args);
        }
        mutated = true;
        if (mutation !== "unlink-after-open") {
          await fs.rename(replacement, source);
          const handle = await open(...args);
          if (mutation === "replace-around-open") {
            await fs.writeFile(replacement, "latest");
            await fs.rename(replacement, source);
          }
          return handle;
        }
        const handle = await open(...args);
        await fs.unlink(source);
        return handle;
      });
      const runtime = createTestRuntime();
      const archive = await createVerifiedBackup(state, { includeWorkspace: true }, runtime);
      const restored = await restoreBackup(state, archive, runtime);
      const archivedEntry = (await listArchiveEntryDetails(archive.archivePath)).find((entry) =>
        entry.path.endsWith("/current.txt"),
      );
      expect(mutated).toBe(true);
      expect(await fs.readFile(path.join(restored.targetPath, archivedEntry!.path), "utf8")).toBe(
        mutation === "unlink-after-open" ? "before" : "after",
      );
      expect(archive.warnings ?? []).toEqual([]);
    });
  });

  it.each(["ENOENT", "EACCES"])(
    "refuses missing required config or source I/O errors: %s",
    async (code) => {
      await withBackupFixture({}, async (state) => {
        await state.writeConfig({});
        const source =
          code === "ENOENT" ? state.configPath : await state.writeText("keep.txt", "data");
        const open = fs.open;
        vi.spyOn(fs, "open").mockImplementation(async (...args) => {
          if (args[0] === source) {
            throw Object.assign(new Error(`injected ${code}`), { code, path: source });
          }
          return await open(...args);
        });
        const output = state.path("backup.tar.gz");
        await expect(
          backupCreateCommand(createTestRuntime(), { output, onlyConfig: code === "ENOENT" }),
        ).rejects.toThrow(
          code === "ENOENT" ? "Required backup source disappeared" : `injected ${code}`,
        );
        await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" });
      });
    },
  );

  it("reports many volatile paths without overflowing the restore manifest", async () => {
    await withBackupFixture({ layout: "split" }, async (state) => {
      await state.writeConfig({ agents: { entries: { main: { workspace: state.workspaceDir } } } });
      const files = Array.from({ length: 9_000 }, (_, index) =>
        path.join(state.workspaceDir, `pending-${index}.tmp.123`),
      );
      for (let offset = 0; offset < files.length; offset += 64) {
        await Promise.all(files.slice(offset, offset + 64).map((file) => fs.writeFile(file, "")));
      }
      const result = await createVerifiedBackup(state, { includeWorkspace: true, json: true });
      expect(result.verified).toBe(true);
      expect(result.skippedVolatileCount).toBe(files.length);
      expect(
        result.skipped
          .filter((entry) => entry.reason === "volatile")
          .map((entry) => entry.sourcePath)
          .toSorted(),
      ).toEqual(files.toSorted());
    });
  });
});
