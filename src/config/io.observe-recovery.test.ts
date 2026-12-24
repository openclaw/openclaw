import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareLegacyConfigMigrationRuntime } from "../commands/doctor/shared/legacy-config-migrate.test-support.js";
import * as directoryDurability from "../infra/directory-durability.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import * as configAudit from "./io.audit.js";
import { listConfigAuditRecordsForTests } from "./io.audit.test-support.js";
import { createConfigIoContext } from "./io.context.js";
import {
  readConfigHealthStateFromStore,
  patchConfigHealthEntryToStore,
} from "./io.health-state.js";
import { createConfigIO } from "./io.js";
import {
  maybeRecoverSuspiciousConfigRead,
  maybeRecoverSuspiciousConfigReadSync,
  recoverConfigFromLastKnownGoodCore,
} from "./io.observe-recovery.js";
import {
  approveRecoveryCandidate,
  clobberedUpdateChannelConfig,
  clobberedUpdateChannelRaw,
  createRecoveryConfigEnv,
  largeRecoverableCoreConfig,
  makeDeps,
  makeSnapshot,
  recoverableCoreConfig,
  recoverableTelegramConfig,
  resolveLastKnownGoodConfigPath,
  seedConfig,
  writeConfigRaw,
} from "./io.observe-recovery.test-support.js";
import * as configObserveState from "./io.observe-state.js";
import { prepareConfigRecoveryFromContext } from "./io.snapshot.js";
import { createConfigIoWorkerFixture } from "./io.worker.test-support.js";
import type { ConfigFileSnapshot } from "./types.js";

type ObserveRecoveryDeps = Parameters<typeof maybeRecoverSuspiciousConfigRead>[0]["deps"];
describe("config observe recovery", () => {
  let fixtureRoot = "";
  let homeCaseId = 0;
  let restoreMigrationRuntime: (() => void) | undefined;
  const workerFixture = createConfigIoWorkerFixture();

  let home = "";
  beforeEach(async () => {
    home = path.join(fixtureRoot, `case-${homeCaseId++}`);
    await fsp.mkdir(home, { recursive: true });
  });

  beforeAll(async () => {
    fixtureRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "openclaw-config-observe-recovery-"));
    await workerFixture.setup(fixtureRoot);
    restoreMigrationRuntime = await prepareLegacyConfigMigrationRuntime();
  });

  afterAll(async () => {
    restoreMigrationRuntime?.();
    await workerFixture.close();
    closeOpenClawStateDatabaseForTest();
    await fsp.rm(fixtureRoot, { recursive: true, force: true });
  });

  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  });

  async function seedConfigBackup(configPath: string, config: Record<string, unknown>) {
    await seedConfig(configPath, config);
    await fsp.copyFile(configPath, `${configPath}.bak`);
  }

  async function writeClobberedUpdateChannel(configPath: string) {
    await fsp.writeFile(configPath, clobberedUpdateChannelRaw, "utf-8");
    return {
      raw: clobberedUpdateChannelRaw,
      parsed: clobberedUpdateChannelConfig,
    };
  }

  async function readObserveEvents(auditPath: string): Promise<Record<string, unknown>[]> {
    const stateDir = path.dirname(path.dirname(auditPath));
    return listConfigAuditRecordsForTests({
      env: { OPENCLAW_STATE_DIR: stateDir },
      homedir: () => stateDir,
    }).filter((event) => event.event === "config.observe");
  }

  async function listClobberFiles(configPath: string) {
    const prefix = `${path.basename(configPath)}.clobbered.`;
    return (await fsp.readdir(path.dirname(configPath))).filter((entry) =>
      entry.startsWith(prefix),
    );
  }

  async function expectPathMissing(targetPath: string) {
    await expect(fsp.stat(targetPath)).rejects.toMatchObject({ code: "ENOENT" });
  }

  const expectRaw = (file: string, raw: string | null) =>
    expect(fsp.readFile(file, "utf8")).resolves.toBe(raw);

  function warnMessages(warn: ReturnType<typeof vi.fn>): string[] {
    return warn.mock.calls.map(([message]) => String(message));
  }

  function expectWarnContaining(warn: ReturnType<typeof vi.fn>, expected: string) {
    expect(warnMessages(warn).join("\n")).toContain(expected);
  }

  function expectWarnNotContaining(warn: ReturnType<typeof vi.fn>, expected: string) {
    expect(warnMessages(warn).join("\n")).not.toContain(expected);
  }

  async function readLastObserveEvent(
    auditPath: string,
  ): Promise<Record<string, unknown> | undefined> {
    return (await readObserveEvents(auditPath)).at(-1);
  }

  function createTestConfigIO(
    fixtureHome: string,
    warn = vi.fn(),
    options: { env?: NodeJS.ProcessEnv; observe?: boolean } = {},
  ) {
    const configPath = path.join(fixtureHome, ".openclaw", "openclaw.json");
    const error = vi.fn();
    const env = createRecoveryConfigEnv(
      fixtureHome,
      configPath,
      path.join(fixtureHome, ".openclaw"),
      options.env,
    );
    const ioOptions = {
      fs,
      env,
      homedir: () => fixtureHome,
      configPath,
      logger: { warn, error },
      ...(options.observe === false ? { observe: false } : {}),
    };
    return { configPath, warn, error, ioOptions, io: createConfigIO(ioOptions) };
  }

  function invalidSnapshot(snapshot: ConfigFileSnapshot, raw: string): ConfigFileSnapshot {
    return {
      ...snapshot,
      raw,
      parsed: { gateway: { mode: 123 } },
      valid: false,
      issues: [{ path: "gateway.mode", message: "Expected string" }],
    };
  }

  async function backupCase(config: Record<string, unknown> = recoverableCoreConfig) {
    const fixture = makeDeps(home);
    await seedConfigBackup(fixture.configPath, config);
    const backupRaw = await fsp.readFile(`${fixture.configPath}.bak`, "utf8");
    const clobbered = await writeClobberedUpdateChannel(fixture.configPath);
    return {
      ...fixture,
      backupRaw,
      clobbered,
      input: { ...fixture, ...clobbered, prepareBackup: approveRecoveryCandidate },
    };
  }

  async function lastGoodCase(config: Record<string, unknown> = recoverableCoreConfig) {
    const fixture = makeDeps(home);
    const snapshot = await makeSnapshot(fixture.configPath, config);
    snapshot.raw = `// Preserve authored JSON5 during last-good recovery.
${snapshot.raw}`;
    await fsp.writeFile(fixture.configPath, snapshot.raw);
    expect(await createConfigIO(fixture.deps).promoteConfigSnapshotToLastKnownGood(snapshot)).toBe(
      true,
    );
    const brokenRaw = "{ gateway: { mode: 123 } }\n";
    await fsp.writeFile(fixture.configPath, brokenRaw);
    return {
      ...fixture,
      snapshot,
      brokenRaw,
      input: {
        deps: fixture.deps,
        snapshot: invalidSnapshot(snapshot, brokenRaw),
        reason: "test-invalid-config",
        prepareCandidate: approveRecoveryCandidate,
      },
    };
  }

  function withAsyncFs(deps: ReturnType<typeof makeDeps>["deps"], overrides: Partial<typeof fsp>) {
    return { ...deps, fs: { ...deps.fs, promises: { ...deps.fs.promises, ...overrides } } };
  }

  async function expectArchive(configPath: string, raw: string) {
    const archived = await listClobberFiles(configPath);
    expect(archived).toHaveLength(1);
    await expectRaw(path.join(path.dirname(configPath), archived[0]!), raw);
  }

  async function recoverBackup(
    input: Parameters<typeof maybeRecoverSuspiciousConfigRead>[0],
    mode: "async" | "sync",
  ) {
    const work = new AsyncWorkScope();
    try {
      return await work.run(() =>
        mode === "async"
          ? maybeRecoverSuspiciousConfigRead(input)
          : maybeRecoverSuspiciousConfigReadSync(input),
      );
    } finally {
      await work.drain();
    }
  }

  it.each(["async", "sync"] as const)(
    "warns when %s backup restore cannot tighten config permissions",
    async (mode) => {
      const { deps, configPath, warn, input } = await backupCase(recoverableTelegramConfig);
      const error = Object.assign(new Error("EPERM: chmod denied"), { code: "EPERM" });
      const failingFs: ObserveRecoveryDeps["fs"] =
        mode === "async"
          ? {
              ...fs,
              promises: {
                ...fs.promises,
                chmod: async (target, permissions) => {
                  if (target === configPath) {
                    throw error;
                  }
                  await fs.promises.chmod(target, permissions);
                },
              },
            }
          : {
              ...fs,
              chmodSync: (target, permissions) => {
                if (target === configPath) {
                  throw error;
                }
                fs.chmodSync(target, permissions);
              },
            };
      const recovered = await recoverBackup({ ...input, deps: { ...deps, fs: failingFs } }, mode);
      expect(recovered.parsed).toEqual(recoverableTelegramConfig);
      expectWarnContaining(
        warn,
        `Config permission hardening failed (backup restore): ${configPath}: EPERM: chmod denied`,
      );
      expectWarnContaining(warn, `Config auto-restored from backup: ${configPath}`);
    },
  );

  it("rereads a committed backup after its audit closes health admission", async () => {
    const { io, configPath, warn } = createTestConfigIO(home);
    const auditPath = path.join(home, ".openclaw", "logs", "config-audit.jsonl");
    await seedConfigBackup(configPath, largeRecoverableCoreConfig);
    const backupRaw = await fsp.readFile(`${configPath}.bak`, "utf-8");
    await writeConfigRaw(configPath, { meta: { lastTouchedVersion: "2026.5.28" } });
    const captureAppender = configAudit.captureConfigAuditAppender;
    let closedAfterRestore = false;
    const audit = vi
      .spyOn(configAudit, "captureConfigAuditAppender")
      .mockImplementation((...params) => {
        const append = captureAppender(...params);
        return async (record) => {
          await append(record);
          if (
            !closedAfterRestore &&
            record.event === "config.observe" &&
            record.restoredFromBackup
          ) {
            await expectRaw(configPath, backupRaw);
            closedAfterRestore = true;
            await closeOpenClawStateDatabaseAsync();
          }
        };
      });
    try {
      const snapshot = await io.readConfigFileSnapshot({ recoverSuspicious: true });
      expect(closedAfterRestore).toBe(true);
      expect(snapshot.valid).toBe(true);
      expect(snapshot.raw).toBe(backupRaw);
      expect(snapshot.config.gateway?.mode).toBe("local");
      expect(snapshot.config.gateway?.trustedProxies).toEqual(
        largeRecoverableCoreConfig.gateway.trustedProxies,
      );
      await expectRaw(configPath, backupRaw);
      expectWarnContaining(warn, "Config health-state write failed:");
      const events = await readObserveEvents(auditPath);
      expect(events).toHaveLength(1);
      expect(events[0]?.restoredFromBackup).toBe(true);
      await closeOpenClawStateDatabaseAsync();
      expect((await io.readConfigFileSnapshot({ recoverSuspicious: true })).raw).toBe(backupRaw);
    } finally {
      audit.mockRestore();
    }
  });

  it.each(["load", "snapshot"] as const)(
    "%s restores JSON5 backup bytes and clears discarded config env vars",
    async (method) => {
      const env: NodeJS.ProcessEnv = {};
      const { io, configPath } = createTestConfigIO(home, vi.fn(), { env });
      await seedConfigBackup(configPath, recoverableCoreConfig);
      const backupRaw = '{ // Authored JSON5 backup\n gateway: { mode: "local", },\n}\n';
      await fsp.writeFile(`${configPath}.bak`, backupRaw);
      await writeConfigRaw(configPath, {
        meta: { lastTouchedVersion: "2026.5.28" },
        env: { vars: { OPENCLAW_CLOBBER_ONLY: "bad" } },
      });
      const config =
        method === "load"
          ? io.loadConfig()
          : (await io.readConfigFileSnapshot({ recoverSuspicious: true })).config;
      expect(config.gateway?.mode).toBe("local");
      expect(env.OPENCLAW_CLOBBER_ONLY).toBeUndefined();
      await expectRaw(configPath, backupRaw);
    },
  );

  it("does not auto-restore read snapshots when observation is disabled", async () => {
    const { io, configPath } = createTestConfigIO(home, vi.fn(), { observe: false });
    await seedConfigBackup(configPath, recoverableCoreConfig);
    const clobbered = await writeConfigRaw(configPath, {
      meta: { lastTouchedVersion: "2026.5.28" },
    });

    const snapshot = await io.readConfigFileSnapshot({ recoverSuspicious: true });

    expect(snapshot.valid).toBe(true);
    expect(snapshot.config.gateway?.mode).toBeUndefined();
    await expectRaw(configPath, clobbered.raw);
    expect(listConfigAuditRecordsForTests({ env: { HOME: home }, homedir: () => home })).toEqual(
      [],
    );
  });

  it("does not auto-restore include-authored roots from stale full-file backups", async () => {
    const { io, configPath } = createTestConfigIO(home);
    const auditPath = path.join(home, ".openclaw", "logs", "config-audit.jsonl");
    const includedConfig = largeRecoverableCoreConfig;
    await seedConfigBackup(configPath, includedConfig);
    await fsp.writeFile(
      path.join(path.dirname(configPath), "base.json5"),
      `${JSON.stringify(includedConfig, null, 2)}\n`,
      "utf-8",
    );
    const includeRootRaw = `{\n  "$include": "./base.json5"\n}\n`;
    await fsp.writeFile(configPath, includeRootRaw, "utf-8");

    const snapshot = await io.readConfigFileSnapshot({ recoverSuspicious: true });

    expect(snapshot.valid).toBe(true);
    expect(snapshot.config.gateway?.mode).toBe("local");
    await expectRaw(configPath, includeRootRaw);
    const observe = await readLastObserveEvent(auditPath);
    expect(observe?.restoredFromBackup).toBe(false);
  });

  it.each([
    {
      name: "gateway bind aliases",
      raw: '{\n // historical bind alias\n gateway: { mode: "local", bind: "localhost" }\n}\n',
      method: "snapshot",
    },
    {
      name: "directly authored OTel grpc",
      raw: JSON.stringify({
        gateway: { mode: "local" },
        diagnostics: { otel: { enabled: true, protocol: "grpc", traces: true } },
      }),
      method: "load",
    },
  ])("leaves $name backup repair to Doctor", async ({ raw: backupRaw, method }) => {
    const { io, configPath, warn } = createTestConfigIO(home);
    await fsp.mkdir(path.dirname(configPath), { recursive: true });
    await fsp.writeFile(`${configPath}.bak`, backupRaw, "utf8");
    const clobbered = await writeConfigRaw(configPath, {
      meta: { lastTouchedVersion: "2026.5.28" },
    });
    const snapshot =
      method === "snapshot"
        ? await io.readConfigFileSnapshot({ recoverSuspicious: true })
        : undefined;
    const config = snapshot?.config ?? (await io.loadConfigAsync());
    if (snapshot) {
      expect(snapshot.valid).toBe(true);
    }
    expect(config.gateway?.mode).toBeUndefined();
    expect(config.diagnostics?.otel).toBeUndefined();
    await expectRaw(configPath, clobbered.raw);
    await expectRaw(`${configPath}.bak`, backupRaw);
    await expect(listClobberFiles(configPath)).resolves.toHaveLength(0);
    expectWarnNotContaining(warn, "Config auto-restored");
  });

  it("passes the resolved backup candidate to caller recovery policy", async () => {
    const { io, configPath } = createTestConfigIO(home);
    await fsp.mkdir(path.dirname(configPath), { recursive: true });
    await fsp.writeFile(
      path.join(path.dirname(configPath), "included-meta.json5"),
      '{ meta: { lastTouchedVersion: "2026.4.22" } }\n',
      "utf-8",
    );
    await seedConfigBackup(configPath, {
      $include: "./included-meta.json5",
      gateway: { mode: "local" },
    });
    const clobbered = await writeConfigRaw(configPath, {});
    let candidateVersion: string | undefined;
    let currentConfig: Record<string, unknown> | undefined;

    const allowSuspiciousRecovery = vi.fn(
      (candidate: ConfigFileSnapshot["config"], current: ConfigFileSnapshot["config"]) => {
        candidateVersion = candidate.meta?.lastTouchedVersion;
        currentConfig = current;
        return false;
      },
    );
    await io.readConfigFileSnapshot({ recoverSuspicious: true, allowSuspiciousRecovery });
    await io.readConfigFileSnapshot({ recoverSuspicious: true, allowSuspiciousRecovery });
    expect(allowSuspiciousRecovery).toHaveBeenCalledTimes(2);
    expect(await listClobberFiles(configPath)).toHaveLength(0);

    expect(candidateVersion).toBe("2026.4.22");
    expect(currentConfig).toBeDefined();
    expect(currentConfig?.meta).toBeUndefined();
    await expectRaw(configPath, clobbered.raw);
  });

  it("validates backup candidates without leaking their env into live state", async () => {
    const env = {} as NodeJS.ProcessEnv;
    const { io, configPath } = createTestConfigIO(home, vi.fn(), { env });
    await seedConfigBackup(configPath, {
      gateway: { mode: "local" },
      env: { vars: { OPENCLAW_BACKUP_ONLY: "stale" } },
      agents: { defaults: { model: 123 } },
    });
    const clobbered = await writeConfigRaw(configPath, {
      meta: { lastTouchedVersion: "2026.5.28" },
    });
    const snapshot = await io.readConfigFileSnapshot({ recoverSuspicious: true });
    expect(snapshot.valid).toBe(true);
    expect(snapshot.config.gateway?.mode).toBeUndefined();
    expect(await fsp.readFile(configPath, "utf-8")).toBe(clobbered.raw);
    expect(await listClobberFiles(configPath)).toHaveLength(0);
    expect(env.OPENCLAW_BACKUP_ONLY).toBeUndefined();
  });

  it("recovery refuses a backup without gateway mode despite a stale healthy fingerprint", async () => {
    const { deps, configPath, auditPath } = makeDeps(home);
    const snapshot = await makeSnapshot(configPath, recoverableTelegramConfig);
    await createConfigIO(deps).promoteConfigSnapshotToLastKnownGood(snapshot);
    await fsp.writeFile(
      `${configPath}.bak`,
      `${JSON.stringify({ meta: { lastTouchedVersion: "2026.4.22" } })}\n`,
      "utf-8",
    );
    const clobbered = await writeClobberedUpdateChannel(configPath);
    const prepareBackup = vi.fn(approveRecoveryCandidate);
    const input = { deps, configPath, ...clobbered, prepareBackup };

    const recovered = await maybeRecoverSuspiciousConfigRead(input);

    expect(prepareBackup).not.toHaveBeenCalled();
    expect(recovered).toEqual(clobbered);
    await expectRaw(configPath, clobbered.raw);
    await expect(readObserveEvents(auditPath)).resolves.toEqual([]);
  });

  it("async backup recovery defers while the forensic snapshot lock is held", async () => {
    const { configPath, auditPath, warn, backupRaw, clobbered, input } = await backupCase();
    const lockPath = `${configPath}.clobber.lock`;
    await fsp.mkdir(lockPath);

    await recoverBackup(input, "async");

    await expectRaw(configPath, clobbered.raw);
    expect(await listClobberFiles(configPath)).toEqual([]);
    expect(await readObserveEvents(auditPath)).toEqual([]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("recovery deferred"));
    await fsp.rmdir(lockPath);

    await recoverBackup(input, "async");

    await expectRaw(configPath, backupRaw);
    await expectArchive(configPath, clobbered.raw);
    expect((await readObserveEvents(auditPath)).at(-1)?.restoredFromBackup).toBe(true);
  });

  it.each(
    (["async", "sync", "prefix", "last-good"] as const).flatMap((route) =>
      (["lock", "archive"] as const).map((failure) => ({ route, failure })),
    ),
  )("$route recovery preserves source bytes after $failure failure", async ({ route, failure }) => {
    const { deps, configPath, auditPath, warn } = makeDeps(home);
    const good = await makeSnapshot(
      configPath,
      route === "last-good"
        ? {
            gateway: { mode: "local", auth: { mode: "token", token: "secret-token" } },
            channels: { discord: { enabled: true, dmPolicy: "pairing" } },
          }
        : recoverableCoreConfig,
    );
    const backupRaw = `// Authored recovery settings\n${good.raw}`;
    await fsp.writeFile(`${configPath}.bak`, backupRaw);
    if (route === "last-good") {
      good.raw = backupRaw;
      await fsp.writeFile(configPath, backupRaw);
      expect(await createConfigIO(deps).promoteConfigSnapshotToLastKnownGood(good)).toBe(true);
    }
    const originalRaw =
      route === "prefix"
        ? `status output\n${backupRaw}`
        : route === "last-good"
          ? "{ gateway: { mode: 123 } }\n"
          : clobberedUpdateChannelRaw;
    await fsp.writeFile(configPath, originalRaw);
    let armed = true;
    let failures = 0;
    const rejectPreservation = (target: unknown, operation: "lock" | "archive") => {
      if (
        armed &&
        operation === failure &&
        typeof target === "string" &&
        (operation === "lock"
          ? target === `${configPath}.clobber.lock`
          : target.startsWith(`${configPath}.clobbered.`))
      ) {
        failures++;
        throw Object.assign(new Error(`forensic ${failure} unavailable`), {
          code: failure === "lock" ? "EACCES" : "ENOSPC",
        });
      }
    };
    const failingFs: ObserveRecoveryDeps["fs"] = {
      ...fs,
      mkdirSync: (...args) => {
        rejectPreservation(args[0], "lock");
        return fs.mkdirSync(...args);
      },
      writeFileSync: (...args) => {
        rejectPreservation(args[0], "archive");
        return fs.writeFileSync(...args);
      },
      promises: {
        ...fs.promises,
        mkdir: new Proxy(fs.promises.mkdir, {
          async apply(target, _receiver, args: Parameters<typeof fsp.mkdir>) {
            rejectPreservation(args[0], "lock");
            return target(...args);
          },
        }),
        writeFile: async (...args) => {
          rejectPreservation(args[0], "archive");
          return fs.promises.writeFile(...args);
        },
      },
    };
    const recoveryDeps = { ...deps, fs: failingFs };
    const io = createConfigIO({
      ...createTestConfigIO(home, warn, { observe: false }).ioOptions,
      fs: failingFs,
    });
    const snapshot =
      route === "prefix" ? await io.readConfigFileSnapshot() : invalidSnapshot(good, originalRaw);
    const recover = () =>
      route === "prefix"
        ? io.recoverConfigFromJsonRootSuffix(snapshot)
        : route === "last-good"
          ? recoverConfigFromLastKnownGoodCore({
              deps: recoveryDeps,
              snapshot,
              reason: "test-invalid-config",
              prepareCandidate: approveRecoveryCandidate,
            })
          : recoverBackup(
              {
                deps: recoveryDeps,
                configPath,
                raw: originalRaw,
                parsed: clobberedUpdateChannelConfig,
                prepareBackup: approveRecoveryCandidate,
              },
              route,
            );
    const healthBefore = readConfigHealthStateFromStore(deps).entries ?? {};
    const result = await recover();

    await expectRaw(configPath, originalRaw);
    await expectRaw(`${configPath}.bak`, backupRaw);
    expect(failures).toBe(1);
    expect(await listClobberFiles(configPath)).toEqual([]);
    expect(await readObserveEvents(auditPath)).toEqual([]);
    expect(readConfigHealthStateFromStore(deps).entries ?? {}).toEqual(healthBefore);
    expectWarnContaining(warn, "recovery deferred");
    if (route === "last-good") {
      await expectRaw(resolveLastKnownGoodConfigPath(configPath), backupRaw);
    }
    if (route === "prefix" || route === "last-good") {
      expect(result).toBe(false);
    } else {
      expect(result).toEqual({ raw: backupRaw, parsed: recoverableCoreConfig });
    }

    armed = false;
    const retryResult = await recover();

    if (route === "prefix" || route === "last-good") {
      expect(retryResult).toBe(true);
    }
    await expectRaw(configPath, route === "prefix" ? good.raw : backupRaw);
    await expectRaw(`${configPath}.bak`, backupRaw);
    await expectArchive(configPath, originalRaw);
    if (route === "last-good") {
      await expectRaw(resolveLastKnownGoodConfigPath(configPath), backupRaw);
      expect((await readObserveEvents(auditPath)).at(-1)).toMatchObject({
        restoredFromBackup: true,
        restoredBackupPath: resolveLastKnownGoodConfigPath(configPath),
      });
      expectWarnContaining(warn, "Rejected validation details: gateway.mode: Expected string.");
    } else if (route !== "prefix") {
      expect((await readObserveEvents(auditPath)).at(-1)?.restoredFromBackup).toBe(true);
    }
  });

  it.each([
    {
      name: "retries recovery on next launch after a failed atomic replace",
      mode: "async",
    },
    {
      name: "sync recovery retries on next launch after a failed atomic replace",
      mode: "sync",
    },
  ] as const)("$name", async ({ mode }) => {
    const { deps, configPath, auditPath, warn, clobbered, input } =
      await backupCase(recoverableTelegramConfig);
    if (process.platform !== "win32") {
      await fsp.chmod(configPath, 0o644);
    }
    const copyError = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const failingFs: ObserveRecoveryDeps["fs"] =
      mode === "async"
        ? {
            ...deps.fs,
            promises: {
              ...deps.fs.promises,
              rename: (source, target) =>
                target === configPath
                  ? Promise.reject(copyError)
                  : deps.fs.promises.rename(source, target),
            },
          }
        : {
            ...deps.fs,
            renameSync: (source, target) => {
              if (target === configPath) {
                throw copyError;
              }
              return deps.fs.renameSync(source, target);
            },
          };
    const recover = async (recoveryDeps: ObserveRecoveryDeps) => {
      return recoverBackup({ ...input, deps: recoveryDeps }, mode);
    };
    const recovered = await recover({ ...deps, fs: failingFs });

    expect((recovered.parsed as { gateway?: { mode?: string } }).gateway?.mode).toBe("local");
    await expectRaw(configPath, clobbered.raw);
    expectWarnContaining(warn, "Config auto-restore from backup failed:");
    expectWarnNotContaining(warn, "Config auto-restored from backup:");
    if (mode === "sync") {
      expectWarnContaining(warn, "EACCES: permission denied");
    }

    const firstEvents = await readObserveEvents(auditPath);
    expect(firstEvents).toHaveLength(1);
    expect(firstEvents[0]).toMatchObject({
      restoredFromBackup: false,
      valid: false,
      restoreErrorCode: "EACCES",
      restoreErrorMessage: "EACCES: permission denied",
    });
    const retryResult = await recover(deps);
    expect((retryResult.parsed as { gateway?: { mode?: string } }).gateway?.mode).toBe("local");
    await expect(fsp.readFile(configPath, "utf-8")).resolves.not.toBe(clobbered.raw);
    const retryEvents = await readObserveEvents(auditPath);
    expect(retryEvents).toHaveLength(2);
    expect(retryEvents[1]?.restoredFromBackup).toBe(true);
    if (process.platform !== "win32") {
      expect((await fsp.stat(configPath)).mode & 0o777).toBe(0o600);
    }
  });

  it("refuses an ordinary recovery whose backup changes during preparation", async () => {
    const { configPath, clobbered, input } = await backupCase(recoverableTelegramConfig);
    const backupPath = `${configPath}.bak`;
    const replacementRaw = `${JSON.stringify({ gateway: { mode: "remote" } }, null, 2)}\n`;

    await expect(
      maybeRecoverSuspiciousConfigRead({
        ...input,
        prepareBackup: (candidate) => {
          fs.writeFileSync(backupPath, replacementRaw, "utf-8");
          return { ok: true, candidate };
        },
      }),
    ).rejects.toThrow("config recovery source changed since preparation");

    await expectRaw(backupPath, replacementRaw);
    await expectRaw(configPath, clobbered.raw);
    expect(await listClobberFiles(configPath)).toEqual([]);
  });

  async function prepareMissingConfigRecovery() {
    const { io, ioOptions, configPath, warn } = createTestConfigIO(home);
    await seedConfigBackup(configPath, recoverableCoreConfig);
    const healthy = await io.readConfigFileSnapshot();
    expect(await io.promoteConfigSnapshotToLastKnownGood(healthy)).toBe(true);
    await fsp.unlink(configPath);
    const recovery = await prepareConfigRecoveryFromContext(
      createConfigIoContext(ioOptions),
      await io.readConfigFileSnapshot(),
      "doctor-repair",
    );
    if (!recovery) {
      throw new Error("Expected a prepared config recovery");
    }
    return { recovery, configPath, healthy, warn };
  }

  it("leaves the config missing and reports how to recover when both publication methods fail", async () => {
    const { recovery, configPath, healthy } = await prepareMissingConfigRecovery();
    const backupPath = `${configPath}.bak`;
    using publication = vi
      .spyOn(directoryDurability, "publishFileExclusive")
      .mockRejectedValueOnce(new FsSafeError("helper-unavailable", "Exclusive rename unavailable"))
      .mockRejectedValueOnce(new FsSafeError("hardlink", "Hard links are unavailable"));
    await expect(recovery.apply()).rejects.toThrow(
      `Could not restore config from ${backupPath} to ${configPath}. Copy the backup to the config path manually, then run "openclaw doctor --fix" again.`,
    );
    expect(publication.mock.calls.map(([options]) => options.strategy)).toEqual([
      "rename-noreplace",
      "link-required",
    ]);
    expect(publication.mock.calls[0]?.[0].expectedSourceIdentity).toMatchObject({
      dev: expect.any(BigInt),
      ino: expect.any(BigInt),
    });
    await expectPathMissing(configPath);
    await expectRaw(backupPath, healthy.raw);
  });

  it.each(["before the source guard", "during publication"] as const)(
    "preserves a config created %s while restoring a missing file",
    async (timing) => {
      const { recovery, configPath, healthy, warn } = await prepareMissingConfigRecovery();
      const replacement = '{"gateway":{"mode":"remote"}}\n';
      const publish = directoryDurability.publishFileExclusive;
      using publication = vi.spyOn(directoryDurability, "publishFileExclusive");
      if (timing === "before the source guard") {
        await fsp.writeFile(configPath, replacement);
      } else {
        publication.mockImplementationOnce(async (...args) => {
          await fsp.writeFile(configPath, replacement);
          return await publish(...args);
        });
      }
      await expect(recovery.apply()).rejects.toMatchObject({
        name: "ConfigMutationConflictError",
        message: expect.stringContaining("config recovery target appeared"),
        retryable: false,
      });
      expect(publication).toHaveBeenCalledTimes(timing === "during publication" ? 1 : 0);
      await expectRaw(configPath, replacement);
      await expectRaw(`${configPath}.bak`, healthy.raw);
      expect(await listClobberFiles(configPath)).toEqual([]);
      expectWarnNotContaining(warn, "Original config kept at");
    },
  );

  it.each(["config", "backup"] as const)(
    "does not overwrite an ordinary recovery source changed during archival: %s",
    async (source) => {
      const { deps, configPath, warn, clobbered, input } = await backupCase();
      const changedPath = source === "config" ? configPath : `${configPath}.bak`;
      const replacementRaw = '{"gateway":{"mode":"remote"}}';
      const racingDeps = withAsyncFs(deps, {
        writeFile: async (...args: Parameters<typeof fsp.writeFile>) => {
          await fsp.writeFile(...args);
          if (typeof args[0] === "string" && args[0].includes(".clobbered.")) {
            await fsp.writeFile(changedPath, replacementRaw);
          }
        },
      });
      const result = await maybeRecoverSuspiciousConfigRead({
        ...input,
        deps: racingDeps,
      });
      expect(result).toEqual(clobbered);
      await expectRaw(configPath, source === "config" ? replacementRaw : clobbered.raw);
      await expectRaw(changedPath, replacementRaw);
      await expectArchive(configPath, clobbered.raw);
      expectWarnContaining(warn, "config recovery source changed since preparation");
    },
  );

  it.each(["config", "last-good"] as const)(
    "refuses last-good source changes during archival: %s",
    async (source) => {
      const { deps, configPath, brokenRaw, input } = await lastGoodCase();
      const changedPath =
        source === "config" ? configPath : resolveLastKnownGoodConfigPath(configPath);
      const replacementRaw = '{"gateway":{"mode":"remote"}}';
      const racingDeps = withAsyncFs(deps, {
        writeFile: async (...args: Parameters<typeof fsp.writeFile>) => {
          await fsp.writeFile(...args);
          if (typeof args[0] === "string" && args[0].includes(".clobbered.")) {
            await fsp.writeFile(changedPath, replacementRaw);
          }
        },
      });
      await expect(
        recoverConfigFromLastKnownGoodCore({
          ...input,
          deps: racingDeps,
        }),
      ).rejects.toThrow("config recovery source changed since preparation");
      await expectRaw(configPath, source === "config" ? replacementRaw : brokenRaw);
      await expectRaw(changedPath, replacementRaw);
      await expectArchive(configPath, brokenRaw);
    },
  );

  it("does not promote an older snapshot over the last-good copy after its source changes", async () => {
    const { deps, configPath } = makeDeps(home);
    const original = await makeSnapshot(configPath, recoverableCoreConfig);
    expect(await createConfigIO(deps).promoteConfigSnapshotToLastKnownGood(original)).toBe(true);
    const selected = await makeSnapshot(configPath, {
      ...recoverableCoreConfig,
      gateway: { ...recoverableCoreConfig.gateway, mode: "remote" },
    });
    const replacementRaw = '{"gateway":{"mode":"local","port":18721}}';
    const racingDeps = withAsyncFs(deps, {
      stat: (async (...args: Parameters<typeof fsp.stat>) => {
        const stat = await fsp.stat(...args);
        if (args[0] === configPath) {
          await fsp.writeFile(configPath, replacementRaw);
        }
        return stat;
      }) as typeof fsp.stat,
    });
    await expect(
      createConfigIO(racingDeps).promoteConfigSnapshotToLastKnownGood(selected),
    ).rejects.toThrow("config recovery source changed since preparation");
    await expectRaw(configPath, replacementRaw);
    await expectRaw(resolveLastKnownGoodConfigPath(configPath), original.raw);
    expect(await listClobberFiles(configPath)).toEqual([]);
  });

  it.each([
    { mode: "OPENCLAW_CONFIG_READONLY", operation: "promotion" },
    { mode: "OPENCLAW_NIX_MODE", operation: "restoration" },
  ])(
    "$mode skips last-known-good $operation without source writes",
    async ({ mode, operation }) => {
      const { deps, configPath } = makeDeps(home);
      const snapshot = await makeSnapshot(configPath, recoverableCoreConfig);
      if (operation === "restoration") {
        await expect(
          createConfigIO(deps).promoteConfigSnapshotToLastKnownGood(snapshot),
        ).resolves.toBe(true);
      }
      deps.env[mode] = "1";
      if (operation === "promotion") {
        await expect(
          createConfigIO(deps).promoteConfigSnapshotToLastKnownGood(snapshot),
        ).resolves.toBe(false);
        await expectPathMissing(resolveLastKnownGoodConfigPath(configPath));
        await expectRaw(configPath, snapshot.raw);
      } else {
        const brokenRaw = "{ gateway: { mode: 123 } }\n";
        await fsp.writeFile(configPath, brokenRaw, "utf-8");
        await expect(
          recoverConfigFromLastKnownGoodCore({
            deps,
            snapshot: invalidSnapshot(snapshot, brokenRaw),
            reason: "test-readonly-config",
            prepareCandidate: approveRecoveryCandidate,
          }),
        ).resolves.toBe(false);
        await expectRaw(configPath, brokenRaw);
        await expectRaw(resolveLastKnownGoodConfigPath(configPath), snapshot.raw);
      }
      await expect(listClobberFiles(configPath)).resolves.toHaveLength(0);
    },
  );

  it("leaves the active config untouched when its owner rejects last-known-good recovery", async () => {
    const { configPath, warn, brokenRaw, input } = await lastGoodCase();
    const restored = await recoverConfigFromLastKnownGoodCore({
      ...input,
      prepareCandidate: () => ({
        ok: false,
        reason: "candidate cannot converge under the current schema",
      }),
    });

    expect(restored).toBe(false);
    await expectRaw(configPath, brokenRaw);
    await expect(listClobberFiles(configPath)).resolves.toHaveLength(0);
    expectWarnContaining(warn, "candidate cannot converge under the current schema");
  });

  it("does not restore stale last-known-good for plugin schema evolution issues", async () => {
    const { deps, configPath, warn } = makeDeps(home);
    const staleSnapshot = await makeSnapshot(configPath, recoverableCoreConfig);
    expect(await createConfigIO(deps).promoteConfigSnapshotToLastKnownGood(staleSnapshot)).toBe(
      true,
    );
    const active = await writeConfigRaw(configPath, {
      gateway: { mode: "local" },
      plugins: { entries: { "lossless-claw": { config: { cacheAwareCompaction: true } } } },
    });
    expect(
      await recoverConfigFromLastKnownGoodCore({
        deps,
        snapshot: {
          ...staleSnapshot,
          ...active,
          valid: false,
          issues: [
            {
              path: "plugins.entries.lossless-claw.config.cacheAwareCompaction",
              message: "invalid config: must NOT have additional properties",
            },
          ],
        },
        reason: "reload-invalid-config",
        prepareCandidate: approveRecoveryCandidate,
      }),
    ).toBe(false);
    await expectRaw(configPath, active.raw);
    expectWarnContaining(warn, "Config last-known-good recovery skipped");
  });

  it("refuses to promote redacted secret placeholders", async () => {
    const warn = vi.fn();
    const { deps, configPath } = makeDeps(home, warn);
    const snapshot = await makeSnapshot(configPath, {
      gateway: { mode: "local", auth: { mode: "token", token: "***" } },
    });

    await expect(createConfigIO(deps).promoteConfigSnapshotToLastKnownGood(snapshot)).resolves.toBe(
      false,
    );
    await expectPathMissing(resolveLastKnownGoodConfigPath(configPath));
    expectWarnContaining(warn, "Config last-known-good promotion skipped");
  });
  it("preserves another config and a later promotion while an async observation is pending", async () => {
    const first = createTestConfigIO(home);
    const secondPath = path.join(home, ".openclaw", "second.json");
    const options = first.ioOptions;
    await fsp.mkdir(path.dirname(first.configPath), { recursive: true });
    const raw = JSON.stringify({
      meta: { lastTouchedVersion: "2026.9.4" },
      gateway: { mode: "local" },
    });
    await fsp.writeFile(first.configPath, raw);
    await fsp.writeFile(secondPath, raw);
    const snapshotA = await createConfigIO({
      ...options,
      configPath: first.configPath,
      observe: false,
    }).readConfigFileSnapshot();
    const snapshotB = await createConfigIO({
      ...options,
      configPath: secondPath,
      observe: false,
    }).readConfigFileSnapshot();
    const old = configObserveState.createConfigHealthFingerprint({
      raw,
      parsed: snapshotA.parsed,
      stat: fs.statSync(first.configPath),
      observedAt: "2000-01-01T00:00:00.000Z",
    });
    patchConfigHealthEntryToStore(options, first.configPath, { lastPromotedGood: old });
    patchConfigHealthEntryToStore(options, secondPath, {
      lastKnownGood: old,
      lastPromotedGood: old,
    });
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const readFingerprint = configObserveState.readConfigFingerprintForPath;
    let held = false;
    const spy = vi
      .spyOn(configObserveState, "readConfigFingerprintForPath")
      .mockImplementation(async (deps, candidatePath) => {
        const result = await readFingerprint(deps, candidatePath);
        if (candidatePath === `${first.configPath}.bak` && !held) {
          held = true;
          entered.resolve();
          await release.promise;
        }
        return result;
      });
    const pending = first.io.readConfigFileSnapshot();
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error("Observation completed before its backup read");
        }),
      ]);
      expect(await first.io.promoteConfigSnapshotToLastKnownGood(snapshotA)).toBe(true);
      expect(
        await createConfigIO({
          ...options,
          configPath: secondPath,
        }).promoteConfigSnapshotToLastKnownGood(snapshotB),
      ).toBe(true);
      const promoted = readConfigHealthStateFromStore(options);
      expect(promoted.entries?.[first.configPath]?.lastPromotedGood).not.toEqual(old);
      release.resolve();
      expect((await pending).valid).toBe(true);
      await closeOpenClawStateDatabaseAsync();
      const settled = readConfigHealthStateFromStore(options);
      expect(settled.entries?.[first.configPath]?.lastPromotedGood).toEqual(
        promoted.entries?.[first.configPath]?.lastPromotedGood,
      );
      expect(settled.entries?.[secondPath]).toEqual(promoted.entries?.[secondPath]);
      expect(settled.entries?.[first.configPath]?.lastObservedSuspiciousSignature).toBeNull();
    } finally {
      release.resolve();
      await pending;
      spy.mockRestore();
    }
  });
});
