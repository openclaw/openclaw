import fsNode from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useConfigCliIntegrationHarness } from "../cli/config-cli.integration.test-harness.js";
import {
  createPreUpdateConfigSnapshot,
  prepareConfigFileWrite,
  rewriteConfigBackupSet,
  runWithConfigBackupTransform,
} from "./backup-rotation.js";
import { withExecutor } from "./config-executor.test-support.js";
import {
  expectPosixMode,
  IS_WINDOWS,
  resolveConfigPathFromTempState,
} from "./config.backup-rotation.test-helpers.js";
import { createConfigIO } from "./io.factory.js";
import { withTempHome } from "./test-helpers.js";

const { runRegisteredConfigCommand: run, withConfigFileHarness: withConfig } =
  useConfigCliIntegrationHarness();
const set = (key: string, value: string) => run(["config", "set", key, value]);
const loggingRoot = '{"gateway":{"mode":"local"},"logging":{"$include":"logging.json"}}\n';
const withLoggingConfig = (body: Parameters<typeof withConfig>[2]) =>
  withConfig("openclaw-config-include-backup-", loggingRoot, body);
function afterCall<A extends unknown[], R>(
  call: (...args: A) => R,
  after: (value: R, ...args: A) => void,
) {
  return (...args: A): R => {
    const value = call(...args);
    after(value, ...args);
    return value;
  };
}
async function expectFile(file: string, raw: string, mode?: number) {
  await expect(fs.readFile(file, "utf8")).resolves.toBe(raw);
  if (mode !== undefined) {
    expectPosixMode((await fs.stat(file)).mode, mode);
  }
}

async function expectPathMissing(filePath: string): Promise<void> {
  await expect(fs.stat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
}

function failBackupRename(targetPath: string) {
  const backupPath = `${targetPath}.bak`;
  const renameSync = fsNode.renameSync;
  return vi.spyOn(fsNode, "renameSync").mockImplementation((source, target) => {
    if (String(target) === backupPath) {
      throw Object.assign(new Error("injected backup rename failure"), { code: "EPERM" });
    }
    return renameSync.call(fsNode, source, target);
  });
}

const createSnapshot = (
  configPath: string,
  overrides: Partial<Parameters<typeof createPreUpdateConfigSnapshot>[0]["fs"]> = {},
) =>
  createPreUpdateConfigSnapshot({
    configPath,
    fs: {
      writeFile: fs.writeFile,
      rename: fs.rename,
      rm: fs.rm,
      readFile: fs.readFile,
      existsSync: fsNode.existsSync,
      ...overrides,
    },
  });

describe("config backup rotation", () => {
  it.each([false, true])(
    "rolls back a failed recovery set without overwriting concurrent edits (%s)",
    async (concurrentEdit) => {
      await withTempHome(async () => {
        const root = resolveConfigPathFromTempState();
        const include = `${root}.include`;
        const rootBackup = `${root}.bak`;
        const includeBackup = `${include}.bak`;
        const originalRoot = '{"previous":"root"}\n';
        const originalInclude = '{"previous":"include"}\n';
        const externalRoot = '{"external":"edit"}\n';
        await fs.writeFile(root, "{}");
        await fs.writeFile(include, "{}");
        await fs.writeFile(rootBackup, originalRoot);
        await fs.writeFile(includeBackup, originalInclude);
        const rename = fsNode.renameSync;
        const failure = vi.spyOn(fsNode, "renameSync").mockImplementation((source, destination) => {
          if (String(destination) === includeBackup) {
            if (concurrentEdit) {
              fsNode.writeFileSync(rootBackup, externalRoot);
            }
            throw Object.assign(new Error("injected recovery rename failure"), { code: "EIO" });
          }
          return rename.call(fsNode, source, destination);
        });
        try {
          await expect(
            rewriteConfigBackupSet({
              configPaths: [root, include],
              files: new Map([
                [rootBackup, { raw: originalRoot, content: '{"restored":"root"}\n' }],
                [includeBackup, { raw: originalInclude, content: "{}\n" }],
              ]),
              env: process.env,
            }),
          ).rejects.toThrow("injected recovery rename failure");
        } finally {
          failure.mockRestore();
        }
        await expectFile(rootBackup, concurrentEdit ? externalRoot : originalRoot);
        await expectFile(includeBackup, originalInclude);
      });
    },
  );

  it("limits backup transforms to their paths and operation lifetime", async () => {
    await withTempHome(async () => {
      const selected = resolveConfigPathFromTempState();
      const other = `${selected}.other`;
      await fs.writeFile(selected, "selected-old");
      await fs.writeFile(other, "other-old");
      const write = async (configPath: string, content: string) => {
        await using prepared = await prepareConfigFileWrite({
          configPath,
          content,
          previousRaw: await fs.readFile(configPath, "utf8"),
          fsModule: fsNode,
        });
        prepared.publish();
      };
      const release = Promise.withResolvers<void>();
      const { late } = await runWithConfigBackupTransform(
        [selected],
        () => "scrubbed",
        async () => {
          const delayedWrite = release.promise.then(() => write(selected, "selected-late"));
          await write(selected, "selected-new");
          await write(other, "other-new");
          return { late: delayedWrite };
        },
      );
      await expectFile(`${selected}.bak`, "scrubbed", 0o600);
      await expectFile(`${other}.bak`, "other-old", 0o600);
      release.resolve();
      await late;
      await expectFile(`${selected}.bak`, "selected-new", 0o600);
    });
  });

  it.skipIf(IS_WINDOWS)("preserves parent permissions when rewriting a backup", async () => {
    await withTempHome(async () => {
      const configPath = resolveConfigPathFromTempState();
      const directory = path.dirname(configPath);
      const backupPath = `${configPath}.bak`;
      await fs.chmod(directory, 0o755);
      await fs.writeFile(backupPath, "original", { mode: 0o600 });

      await rewriteConfigBackupSet({
        configPaths: [configPath],
        files: new Map([[backupPath, { raw: "original", content: "scrubbed" }]]),
        env: process.env,
      });

      await expectFile(backupPath, "scrubbed", 0o600);
      expectPosixMode((await fs.stat(directory)).mode, 0o755);
    });
  });

  it("preserves recovery history when the backup transform refuses staging", async () => {
    await withTempHome(async () => {
      const configPath = resolveConfigPathFromTempState();
      const paths = ["", ".bak", ".bak.1", ".bak.2", ".bak.3", ".bak.4"].map(
        (suffix) => `${configPath}${suffix}`,
      );
      for (const [index, file] of paths.entries()) {
        await fs.writeFile(file, `recovery-${index}`);
      }
      const before = await Promise.all(paths.map((file) => fs.readFile(file, "utf8")));
      await expect(
        runWithConfigBackupTransform(
          [configPath],
          () => {
            throw new Error("backup transform refused");
          },
          () =>
            prepareConfigFileWrite({
              configPath,
              content: "next",
              previousRaw: before[0]!,
              fsModule: fsNode,
            }),
        ),
      ).rejects.toThrow("backup transform refused");
      expect(await Promise.all(paths.map((file) => fs.readFile(file, "utf8")))).toEqual(before);
    });
  });

  it("openclaw config set keeps five recovery points and preserves manual and pre-update backups", async () => {
    const original = '{"gateway":{"mode":"local","port":19000}}\n';
    await withConfig("openclaw-config-backup-ring-", original, async ({ configPath }) => {
      const readPort = async (suffix = "") => {
        const raw = await fs.readFile(`${configPath}${suffix}`, "utf-8");
        return (JSON.parse(raw) as { gateway: { port: number } }).gateway.port;
      };
      const manualBackupPath = `${configPath}.bak.20260808`;
      const manualBackupContent = '{"gateway":{"mode":"local","port":18000}}\n';

      await fs.writeFile(manualBackupPath, manualBackupContent, "utf-8");
      await createSnapshot(configPath);
      for (let version = 1; version <= 6; version += 1) {
        await set("gateway.port", String(19000 + version));
      }

      await expect(
        Promise.all(["", ".bak", ".bak.1", ".bak.2", ".bak.3", ".bak.4"].map(readPort)),
      ).resolves.toEqual([19006, 19005, 19004, 19003, 19002, 19001]);
      for (const suffix of [".bak", ".bak.1"]) {
        expectPosixMode((await fs.stat(`${configPath}${suffix}`)).mode, 0o600);
      }
      await expectPathMissing(`${configPath}.bak.5`);
      await expectFile(`${configPath}.pre-update`, original, 0o600);
      await expectFile(manualBackupPath, manualBackupContent);
    });
  });

  it("openclaw config set preserves original include bytes in private recovery backups", async () => {
    const original = '{"level":"info"}\n';
    await withLoggingConfig(async ({ configPath, tempDir }) => {
      const target = path.join(tempDir, "logging.json");
      await fs.writeFile(target, original, { mode: 0o600 });
      const previousBackup = '{"level":"warn"}\n';
      await fs.writeFile(`${target}.bak`, previousBackup, { mode: 0o644 });

      await set("logging.level", "debug");

      expect(JSON.parse(await fs.readFile(target, "utf8")).level).toBe("debug");
      await expectFile(`${target}.bak`, original, 0o600);
      await expectFile(`${target}.bak.1`, previousBackup, 0o600);
      await expectFile(configPath, loggingRoot);
    });
  });

  it.each(["root", "include"])("continues after %s backup rotation fails", async (owner) => {
    const root = owner === "root";
    const original = root ? '{"gateway":{"mode":"local","port":19000}}\n' : '{"level":"info"}\n';
    await withConfig(
      "openclaw-config-backup-warning-",
      root ? original : loggingRoot,
      async ({ configPath, tempDir }) => {
        const target = root ? configPath : path.join(tempDir, "logging.json");
        if (!root) {
          await fs.writeFile(target, original, { mode: 0o600 });
        }
        using _ = failBackupRename(target);
        using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        await set(root ? "gateway.port" : "logging.level", root ? "19001" : "debug");
        expect(JSON.parse(await fs.readFile(target, "utf8"))).toMatchObject(
          root ? { gateway: { mode: "local", port: 19001 } } : { level: "debug" },
        );
        await expectPathMissing(`${target}.bak`);
        expect(warn).toHaveBeenCalledOnce();
        const message = warn.mock.calls[0]?.[0];
        expect(message).toContain("Config backup rotation failed");
        expect(message).toContain("openclaw backup create --verify");
        expect(message).not.toContain(target);
        expect(message).not.toContain(original);
      },
    );
  });

  it.skipIf(IS_WINDOWS).each(["symlink", "hardlink"])(
    "openclaw config set leaves an external file unchanged through an include backup %s",
    async (linkKind) => {
      await withLoggingConfig(async ({ configPath, tempDir }) => {
        const includePath = path.join(tempDir, "logging.json");
        const externalPath = path.join(tempDir, "external.txt");
        const externalRaw = "external file must stay unchanged\n";
        await fs.writeFile(includePath, '{"level":"info"}\n');
        await fs.writeFile(externalPath, externalRaw, { mode: 0o644 });
        await fs.chmod(externalPath, 0o644);
        expectPosixMode((await fs.stat(externalPath)).mode, 0o644);
        const backupPath = `${includePath}.bak`;
        await (linkKind === "symlink" ? fs.symlink : fs.link)(externalPath, backupPath);

        await set("logging.level", "debug");

        expect(JSON.parse(await fs.readFile(includePath, "utf8"))).toEqual({ level: "debug" });
        await expectFile(configPath, loggingRoot);
        await expectFile(externalPath, externalRaw, 0o644);
        await expectFile(backupPath, externalRaw);
        await expectPathMissing(`${backupPath}.1`);
      });
    },
  );

  it.each(["unlink", "rename", "fchmod"] as const)(
    "stops backup maintenance when executor authority ends after %s",
    async (revokeAfter) => {
      await withTempHome(async (home) =>
        withExecutor(home, "config-backup-fence", async (assertCurrent, revoke) => {
          const configPath = resolveConfigPathFromTempState();
          const raw = '{"gateway":{"mode":"local","port":18789}}\n';
          await fs.writeFile(configPath, raw);
          const backupPaths = ["", ".1", ".2", ".3", ".4"].map(
            (suffix) => `${configPath}.bak${suffix}`,
          );
          for (const [index, backupPath] of backupPaths.entries()) {
            await fs.writeFile(backupPath, `recovery-${index}`, { mode: 0o644 });
          }
          const readBackups = () =>
            backupPaths.map((backupPath) => {
              const stat = fsNode.statSync(backupPath, { throwIfNoEntry: false });
              return stat
                ? { raw: fsNode.readFileSync(backupPath, "utf8"), mode: stat.mode }
                : null;
            });
          let atRevocation: ReturnType<typeof readBackups> | undefined;
          const backupInodes = new Set(backupPaths.map((file) => fsNode.statSync(file).ino));
          const mutationsAfterRevocation: string[] = [];
          const afterMutation = (operation: typeof revokeAfter, target: fsNode.PathLike) => {
            if (!String(target).includes(".bak")) {
              return;
            }
            if (atRevocation) {
              mutationsAfterRevocation.push(operation);
            } else if (operation === revokeAfter) {
              revoke();
              atRevocation = readBackups();
            }
          };
          const io = createConfigIO({
            env: { ...process.env, OPENCLAW_CONFIG_PATH: configPath },
            homedir: () => home,
            observe: false,
            pluginValidation: "skip",
            fs: {
              ...fsNode,
              unlinkSync: afterCall(fsNode.unlinkSync, (_, target) =>
                afterMutation("unlink", target),
              ),
              renameSync: afterCall(fsNode.renameSync, (_, _source, target) =>
                afterMutation("rename", target),
              ),
              fchmodSync: afterCall(fsNode.fchmodSync, (_, fd) => {
                if (backupInodes.has(fsNode.fstatSync(fd).ino)) {
                  afterMutation("fchmod", ".bak");
                }
              }),
            },
          });
          const { snapshot, writeOptions } = await io.readConfigFileSnapshotForWrite();

          await expect(
            io.writeConfigFile(
              { gateway: { mode: "local", port: 19001 } },
              { ...writeOptions, baseSnapshot: snapshot, assertCurrent },
            ),
          ).rejects.toThrow(/executor ownership is no longer current|source ownership changed/);

          expect(atRevocation).toBeDefined();
          expect(mutationsAfterRevocation).toEqual([]);
          expect(readBackups()).toEqual(atRevocation);
          expect(await fs.readFile(configPath, "utf8")).toBe(raw);
        }),
      );
    },
  );

  it("createPreUpdateConfigSnapshot replaces a preexisting snapshot once per process", async () => {
    await withTempHome(async () => {
      const configPath = resolveConfigPathFromTempState();
      const snapshotPath = `${configPath}.pre-update`;
      await fs.writeFile(configPath, "current", { mode: 0o600 });
      await fs.writeFile(snapshotPath, "stale", { mode: 0o600 });

      await createSnapshot(configPath);
      await expectFile(snapshotPath, "current");

      await fs.writeFile(configPath, "second");
      await createSnapshot(configPath);
      await expectFile(snapshotPath, "current");
    });
  });

  it("createPreUpdateConfigSnapshot is a no-op when config does not exist", async () => {
    await withTempHome(async () => {
      const configPath = resolveConfigPathFromTempState();
      await createSnapshot(configPath);

      await expectPathMissing(`${configPath}.pre-update`);
    });
  });

  it.each(["write", "rename"] as const)(
    "preserves the published rollback point after an interrupted snapshot %s",
    async (failure) => {
      await withTempHome(async () => {
        const configPath = resolveConfigPathFromTempState();
        const snapshotPath = `${configPath}.pre-update`;
        const previous = '{"gateway":{"mode":"local","port":19000}}\n';
        const next = '{"gateway":{"mode":"local","port":19001}}\n';
        await fs.writeFile(configPath, next, { mode: 0o600 });
        await fs.writeFile(snapshotPath, previous, { mode: 0o600 });
        let visibleDuringWrite: string | undefined;

        const interrupt = async () => {
          throw new Error("injected snapshot publication failure");
        };
        await createSnapshot(configPath, {
          rename: failure === "rename" ? interrupt : fs.rename,
          writeFile: async (file, content, options) => {
            if (failure === "rename") {
              await fs.writeFile(file, content, options);
              visibleDuringWrite = await fs.readFile(snapshotPath, "utf8");
              return;
            }
            await fs.writeFile(file, content.slice(0, 20), options);
            visibleDuringWrite = await fs.readFile(snapshotPath, "utf8");
            await interrupt();
          },
        });

        expect(visibleDuringWrite).toBe(previous);
        await expectFile(snapshotPath, previous, 0o600);
        expect(await fs.readdir(path.dirname(configPath))).toEqual(
          expect.not.arrayContaining([expect.stringMatching(/\.tmp$/)]),
        );
        await createSnapshot(configPath);
        await expectFile(snapshotPath, next, 0o600);
      });
    },
  );

  it("retries snapshot after transient read and write errors (#105431)", async () => {
    await withTempHome(async () => {
      const content = "current";
      const fail = async () => {
        throw new Error("transient I/O error");
      };

      for (const failingOperation of ["read", "write"] as const) {
        const configPath = `${resolveConfigPathFromTempState()}.${failingOperation}`;
        await fs.writeFile(configPath, content, { mode: 0o600 });

        await createSnapshot(configPath, {
          readFile: failingOperation === "read" ? fail : fs.readFile,
          writeFile: failingOperation === "write" ? fail : fs.writeFile,
        });
        await expectPathMissing(`${configPath}.pre-update`);

        await createSnapshot(configPath);

        await expectFile(`${configPath}.pre-update`, content);
      }
    });
  });
});
