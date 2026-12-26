import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import * as stateReads from "../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import * as worker from "../state/openclaw-state-worker-store.js";
import { createConfigIO } from "./io.factory.js";
import { readConfigHealthStateFromStore } from "./io.health-state.js";
import * as healthOwner from "./io.health-state.js";
import {
  registerConfigWriteListener,
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
  writeConfigFile,
} from "./io.js";
import {
  createRecoveryBaselineConfig,
  createRecoveryConfigEnv,
  makeSnapshot,
  resolveLastKnownGoodConfigPath,
} from "./io.observe-recovery.test-support.js";
import {
  advanceConfigHealthBaselineForAcceptedWrite,
  captureConfigHealthBaselineForWrite,
  observeConfigSnapshot,
  observeConfigSnapshotSync,
  restoreConfigHealthBaselineForRolledBackWrite,
} from "./io.observe.js";
import { hashConfigRaw, normalizeConfigIoDeps } from "./io.read-helpers.js";
import { resolveAgentModelPrimaryValue } from "./model-input.js";
import { createSnapshot } from "./mutate.test-support.js";
import { withTempHomeConfig } from "./test-helpers.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./types.js";
import { localProvider } from "./utility-model-separation.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    vi.restoreAllMocks();
    clearPluginMetadataLifecycleCaches();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    cleanup();
  }),
);

const expectRaw = (file: string, raw: string | null) =>
  expect(fsp.readFile(file, "utf8")).resolves.toBe(raw);
const expectPromotion = (
  io: ReturnType<typeof createConfigIO>,
  snapshot: ConfigFileSnapshot,
  accepted = true,
) => expect(io.promoteConfigSnapshotToLastKnownGood(snapshot)).resolves.toBe(accepted);
async function promoteCurrent(io: ReturnType<typeof createConfigIO>) {
  const snapshot = await io.readConfigFileSnapshot();
  await expectPromotion(io, snapshot);
  return snapshot;
}
const grownConfig = (config: OpenClawConfig, count = 400): OpenClawConfig => ({
  ...config,
  gateway: {
    mode: "local",
    trustedProxies: Array.from({ length: count }, (_, index) => `192.0.2.${index}`),
  },
});
const verboseConfig = () => ({
  meta: { lastTouchedVersion: "2026.4.23" },
  gateway: { mode: "local" },
  channels: {
    telegram: {
      enabled: true,
      allowFrom: Array.from({ length: 80 }, (_, index) => `telegram:${index}`),
    },
  },
});

describe("config observe recovery promotion", () => {
  it("keeps a newer last-known-good observation when a rolled-back write restores its baseline", async () => {
    const home = tempDirs.make("openclaw-config-lgg-rollback-newer-");
    const warn = vi.fn();
    const error = vi.fn();
    const deps = normalizeConfigIoDeps({ env: {}, homedir: () => home, logger: { warn, error } });
    const configPath = path.join(home, ".openclaw", "openclaw.json");
    const healthyConfig = createRecoveryBaselineConfig();
    const healthy = await makeSnapshot(configPath, healthyConfig);
    await expectPromotion(createConfigIO(deps), healthy);

    const grown = await makeSnapshot(configPath, grownConfig(healthyConfig));
    const capture = await captureConfigHealthBaselineForWrite(deps, configPath, healthy);
    const compensation = await advanceConfigHealthBaselineForAcceptedWrite(deps, capture, {
      raw: grown.raw,
      parsed: grown.parsed,
      resolved: grown.resolved,
    });
    if (!compensation) {
      throw new Error("expected the accepted size-growth write to advance the baseline");
    }

    const newer = await makeSnapshot(configPath, grownConfig(healthyConfig, 300));
    await expectPromotion(createConfigIO(deps), newer);
    await expectRaw(resolveLastKnownGoodConfigPath(configPath), newer.raw);
    expect(warn.mock.calls.map(([message]) => String(message)).join("\n")).not.toContain(
      "Config last-known-good promotion skipped",
    );
    const newerBaseline = readConfigHealthStateFromStore(deps).entries?.[configPath]?.lastKnownGood;
    expect(newerBaseline?.hash).not.toBe(compensation.candidate.hash);

    await restoreConfigHealthBaselineForRolledBackWrite(deps, compensation);

    const restoredEntry = readConfigHealthStateFromStore(deps).entries?.[configPath];
    expect(restoredEntry?.lastKnownGood?.hash).toBe(newerBaseline?.hash);
  });

  it("rereads the health row after a conditional conflict instead of reusing the cached snapshot", async () => {
    const home = tempDirs.make("openclaw-config-lgg-conflict-reread-");
    const warn = vi.fn();
    const error = vi.fn();
    const deps = normalizeConfigIoDeps({ env: {}, homedir: () => home, logger: { warn, error } });
    const configPath = path.join(home, ".openclaw", "openclaw.json");
    const healthyConfig = createRecoveryBaselineConfig();
    const healthy = await makeSnapshot(configPath, healthyConfig);
    await expectPromotion(createConfigIO(deps), healthy);

    const grown = await makeSnapshot(configPath, grownConfig(healthyConfig));
    const capture = await captureConfigHealthBaselineForWrite(deps, configPath);

    requireNodeSqlite();
    const { DatabaseSync } = await import("node:sqlite");
    const databasePath = resolveOpenClawStateSqlitePath({ HOME: home });
    const external = new DatabaseSync(databasePath);
    try {
      const row = external
        .prepare(
          "SELECT last_known_good_json, updated_at_ms FROM config_health_entries WHERE config_path = ?",
        )
        .get(configPath) as { last_known_good_json: string; updated_at_ms: number };
      const fingerprint = JSON.parse(row.last_known_good_json) as { hash: string };
      fingerprint.hash = `${fingerprint.hash}-external`;
      external
        .prepare(
          "UPDATE config_health_entries SET last_known_good_json = ?, updated_at_ms = ? WHERE config_path = ?",
        )
        .run(JSON.stringify(fingerprint), row.updated_at_ms + 1, configPath);
    } finally {
      external.close();
    }

    const compensation = await advanceConfigHealthBaselineForAcceptedWrite(deps, capture, {
      sourceSnapshot: healthy,
      raw: grown.raw,
      parsed: grown.parsed,
      resolved: grown.resolved,
    });
    expect(compensation).not.toBeNull();
    expect(warn.mock.calls.map(([message]) => String(message)).join("\n")).not.toContain(
      "baseline advance did not settle",
    );
    const entry = readConfigHealthStateFromStore(deps).entries?.[configPath];
    expect(entry?.lastKnownGood?.hash).toContain("-external");
  });
});

describe("last-known-good promotion after accepted writes", () => {
  function registerFailingRuntimeOverlay(configPath: string, failure: Error) {
    return registerConfigWriteListener(vi.fn(), {
      ownsRuntimeActivationFor: configPath,
      preCommitRuntimePreflight: async (sourceConfig) => ({
        runtimeConfig: sourceConfig,
        compareConfig: sourceConfig,
        reapplyRuntimeOverlays() {
          throw failure;
        },
        reapplyCompareOverlays: (config) => config,
      }),
    });
  }

  function acceptedWriteFixture() {
    const root = tempDirs.make("openclaw-config-lgg-accepted-write-");
    const configPath = path.join(root, ".openclaw", "openclaw.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const env = createRecoveryConfigEnv(root, configPath, root);
    const io = createConfigIO({
      env,
      configPath,
      homedir: () => root,
      observe: false,
      logger: { warn: vi.fn(), error: vi.fn() },
    });
    return { configPath, env, io, root };
  }

  function seedConfig(configPath: string, config: Record<string, unknown>): string {
    const raw = `${JSON.stringify(config, null, 2)}\n`;
    fs.writeFileSync(configPath, raw, "utf8");
    return raw;
  }

  it.each([
    { anomaly: "size", proxies: 80 },
    { anomaly: "gateway-mode", proxies: 1 },
  ])(
    "does not bless a pre-existing $anomaly truncation through an ordinary accepted edit",
    async ({ anomaly, proxies }) => {
      const { configPath, env, root } = acceptedWriteFixture();
      const warn = vi.fn();
      const io = createConfigIO({
        env,
        configPath,
        homedir: () => root,
        observe: true,
        logger: { warn, error: vi.fn() },
      });
      const healthyRaw = seedConfig(configPath, {
        meta: { lastTouchedVersion: "2026.4.22" },
        gateway: {
          mode: "local",
          trustedProxies: Array.from({ length: proxies }, (_, index) => `192.0.2.${index}`),
        },
      });
      expect(Buffer.byteLength(healthyRaw) < 512).toBe(anomaly === "gateway-mode");
      await promoteCurrent(io);

      seedConfig(configPath, {
        meta: { lastTouchedVersion: "2026.4.22" },
        gateway: { ...(anomaly === "size" ? { mode: "local" } : {}), port: 18789 },
      });
      const truncated = await io.readConfigFileSnapshot();
      await expectPromotion(io, truncated, false);
      expect(warn.mock.calls.flat().join("\n")).toContain(
        "Config last-known-good promotion skipped",
      );
      if (anomaly === "size") {
        expect(warn.mock.calls.flat().join("\n")).toContain("size-drop-vs-last-good");
      }
      await io.writeConfigFile(
        { ...truncated.config, gateway: { ...truncated.config.gateway, port: 19187 } },
        { baseSnapshot: truncated },
      );
      const edited = await io.readConfigFileSnapshot();
      expect(edited.config.gateway?.port).toBe(19187);
      await expectPromotion(io, edited, false);
      expect(fs.readFileSync(configPath + ".last-good", "utf8")).toBe(healthyRaw);

      await io.writeConfigFile(
        { ...edited.config, gateway: { ...edited.config.gateway, port: 19188 } },
        { baseSnapshot: edited },
      );
      await expect(
        io.promoteConfigSnapshotToLastKnownGood(await io.readConfigFileSnapshot()),
      ).resolves.toBe(false);

      fs.writeFileSync(configPath, "{ gateway: { mode: 123 } }\n", "utf8");
      await expect(
        io.recoverConfigFromLastKnownGood({
          snapshot: await io.readConfigFileSnapshot(),
          reason: "test-edited-truncation",
        }),
      ).resolves.toBe(true);
      expect(fs.readFileSync(configPath, "utf8")).toBe(healthyRaw);
    },
  );

  it("advances last-known-good after an accepted intentional size-drop write", async () => {
    const { configPath, io } = acceptedWriteFixture();
    const lastGoodPath = `${configPath}.last-good`;
    seedConfig(configPath, verboseConfig());

    const healthySnapshot = await promoteCurrent(io);
    expect(fs.readFileSync(lastGoodPath, "utf8")).toBe(healthySnapshot.raw);

    const acceptedWrite = await io.writeConfigFile(
      { meta: { lastTouchedVersion: "2026.4.22" }, gateway: { mode: "local" } },
      { allowConfigSizeDrop: true, baseSnapshot: healthySnapshot },
    );
    expect(acceptedWrite.persistedConfig.gateway).toEqual({ mode: "local" });

    const reducedSnapshot = await promoteCurrent(io);
    expect(fs.readFileSync(lastGoodPath, "utf8")).toBe(reducedSnapshot.raw);

    seedConfig(configPath, { gateway: { port: 19187 } });
    const truncatedSnapshot = await io.readConfigFileSnapshot();
    await expectPromotion(io, truncatedSnapshot, false);
    expect(fs.readFileSync(lastGoodPath, "utf8")).toBe(reducedSnapshot.raw);
  });

  it.each(["read failure", "write failure", "lost reply"] as const)(
    "keeps the file committed and reconciles health after %s",
    async (fault) => {
      const { configPath, env, io, root } = acceptedWriteFixture();
      seedConfig(configPath, {
        meta: { lastTouchedVersion: "2026.4.22" },
        gateway: { mode: "local", port: 18789 },
      });
      const before = await promoteCurrent(io);
      const deps = { env, homedir: () => root, logger: console };
      const prior = readConfigHealthStateFromStore(deps).entries?.[configPath];
      const capture = healthOwner.captureConfigHealthStateStore;
      vi.spyOn(healthOwner, "captureConfigHealthStateStore").mockImplementation((...args) => {
        const store = capture(...args);
        return {
          ...store,
          async read() {
            const failure =
              fault === "read failure" && fs.readFileSync(configPath, "utf8") !== before.raw
                ? vi
                    .spyOn(stateReads, "getActiveOpenClawStateDatabaseReadSnapshotAsync")
                    .mockRejectedValueOnce(new Error("synthetic health read failure"))
                : undefined;
            try {
              return await store.read();
            } finally {
              failure?.mockRestore();
            }
          },
          async updateAfterFileCommit(...updateArgs) {
            const execute = worker.runOpenClawStateWorkerOperation;
            const failure = vi.spyOn(worker, "runOpenClawStateWorkerOperation").mockImplementation(
              new Proxy(execute, {
                async apply(target, receiver, operationArgs) {
                  if (fault === "lost reply") {
                    await Reflect.apply(target, receiver, operationArgs);
                  }
                  throw new Error("synthetic health write transport failure");
                },
              }),
            );
            try {
              return await store.updateAfterFileCommit(...updateArgs);
            } finally {
              failure.mockRestore();
            }
          },
        };
      });
      await io.writeConfigFile(
        { ...before.config, gateway: { mode: "local", port: 19187 } },
        { baseSnapshot: before },
      );
      expect(JSON.parse(fs.readFileSync(configPath, "utf8")).gateway.port).toBe(19187);
      const after = readConfigHealthStateFromStore(deps).entries?.[configPath];
      if (fault === "lost reply") {
        expect(after?.lastKnownGood?.hash).not.toBe(prior?.lastKnownGood?.hash);
      } else {
        expect(after).toEqual(prior);
      }
    },
  );

  it.each([false, true])(
    "promotes formatting normalization (intervening observation=%s)",
    async (observe) => {
      const { configPath, env, io, root } = acceptedWriteFixture();
      const lastGoodPath = `${configPath}.last-good`;
      const original = verboseConfig();
      const verboseRaw = `\uFEFF${JSON.stringify(original, null, 12)}\n`;
      fs.writeFileSync(configPath, verboseRaw, "utf8");
      const verboseSnapshot = await promoteCurrent(io);
      expect(fs.readFileSync(lastGoodPath, "utf8")).toBe(verboseRaw);

      const healthDeps = normalizeConfigIoDeps({
        env,
        homedir: () => root,
        logger: { warn: vi.fn(), error: vi.fn() },
      });
      const capture = healthOwner.captureConfigHealthStateStore;
      let observedDuringAdvance = false;
      const outcomes: unknown[] = [];
      const spy = observe
        ? vi.spyOn(healthOwner, "captureConfigHealthStateStore").mockImplementation((...args) => {
            const store = capture(...args);
            return {
              ...store,
              async read() {
                const snapshot = await store.read();
                if (
                  !observedDuringAdvance &&
                  args[1] === configPath &&
                  fs.readFileSync(configPath, "utf8") !== verboseRaw
                ) {
                  observedDuringAdvance = true;
                  observeConfigSnapshotSync(healthDeps, await io.readConfigFileSnapshot());
                }
                return snapshot;
              },
              async updateAfterFileCommit(...updateArgs) {
                const outcome = await store.updateAfterFileCommit(...updateArgs);
                outcomes.push(outcome);
                return outcome;
              },
            };
          })
        : undefined;
      try {
        await io.writeConfigFile(
          { ...original, gateway: { mode: "local", port: 18789 } },
          { baseSnapshot: verboseSnapshot },
        );
      } finally {
        spy?.mockRestore();
      }

      const canonicalRaw = fs.readFileSync(configPath, "utf8");
      expect(observedDuringAdvance).toBe(observe);
      if (observe) {
        expect(outcomes).toEqual([{ status: "conflict" }]);
        expect(
          readConfigHealthStateFromStore(healthDeps).entries?.[configPath]?.lastKnownGood?.hash,
        ).toBe(hashConfigRaw(canonicalRaw));
      }
      expect(Buffer.byteLength(verboseRaw)).toBeGreaterThan(Buffer.byteLength(canonicalRaw) * 2);
      await promoteCurrent(io);
      expect(fs.readFileSync(lastGoodPath, "utf8")).toBe(canonicalRaw);
      fs.writeFileSync(
        configPath,
        `${JSON.stringify({ gateway: { mode: "local", port: 18789 } }, null, 2)}\n`,
        "utf8",
      );
      const truncatedSnapshot = await io.readConfigFileSnapshot();
      await expectPromotion(io, truncatedSnapshot, false);
      expect(fs.readFileSync(lastGoodPath, "utf8")).toBe(canonicalRaw);

      fs.writeFileSync(configPath, "{ gateway: { mode: 123 } }\n", "utf8");
      const brokenSnapshot = await io.readConfigFileSnapshot();
      await expect(
        io.recoverConfigFromLastKnownGood({
          snapshot: brokenSnapshot,
          reason: "test-formatting-baseline",
        }),
      ).resolves.toBe(true);
      expect(fs.readFileSync(configPath, "utf8")).toBe(canonicalRaw);
    },
  );

  it("retains an external formatting reduction through an accepted edit and promotion", async () => {
    const { configPath, env, io, root } = acceptedWriteFixture();
    const config = verboseConfig();
    const verboseRaw = `${JSON.stringify(config, null, 20)}\n`;
    fs.writeFileSync(configPath, verboseRaw);
    await promoteCurrent(io);
    fs.writeFileSync(`${configPath}.bak`, verboseRaw);

    const normalizedRaw = `${JSON.stringify(config, null, 2)}\n`;
    expect(Buffer.byteLength(normalizedRaw)).toBeLessThan(Buffer.byteLength(verboseRaw) / 2);
    fs.writeFileSync(configPath, normalizedRaw);

    const coldIo = createConfigIO({ env, configPath, homedir: () => root, observe: true });
    const normalized = await coldIo.readConfigFileSnapshot({ recoverSuspicious: true });
    expect(normalized.raw).toBe(normalizedRaw);
    await io.writeConfigFile(
      { ...normalized.config, gateway: { ...normalized.config.gateway, port: 19187 } },
      { baseSnapshot: normalized },
    );
    const edited = await coldIo.readConfigFileSnapshot({ recoverSuspicious: true });
    expect(edited.config.gateway?.port).toBe(19187);
    await expectPromotion(io, edited);
    expect(fs.readFileSync(`${configPath}.last-good`, "utf8")).toBe(edited.raw);

    seedConfig(configPath, { gateway: { mode: "local", port: 19188 } });
    await expectPromotion(io, await io.readConfigFileSnapshot(), false);
  });

  it.each([true, false])(
    "checks the source before a write rotates the only backup (hash matches: %s)",
    async (matches) => {
      const { configPath, env, io, root } = acceptedWriteFixture();
      const config = verboseConfig();
      const verbose = `${JSON.stringify(config, null, 10)}\n`;
      fs.writeFileSync(configPath, verbose);
      await promoteCurrent(io);
      fs.renameSync(`${configPath}.last-good`, `${configPath}.bak`);
      const backup = matches ? verbose : `${verbose}\n`;
      fs.writeFileSync(`${configPath}.bak`, backup);
      const compact = JSON.stringify(config);
      expect(Buffer.byteLength(compact)).toBeLessThan(Buffer.byteLength(verbose) / 2);
      fs.writeFileSync(configPath, compact);

      const deps = normalizeConfigIoDeps({ env, configPath, homedir: () => root });
      const baselineHash = () =>
        readConfigHealthStateFromStore(deps).entries?.[configPath]?.lastKnownGood?.hash;
      const source = await io.readConfigFileSnapshot();
      expect(baselineHash()).toBe(hashConfigRaw(verbose));
      await io.writeConfigFile(
        { ...source.config, gateway: { ...source.config.gateway, port: 19187 } },
        { baseSnapshot: source },
      );
      await expectRaw(`${configPath}.bak.1`, backup);
      await expectRaw(`${configPath}.bak`, compact);
      const edited = await io.readConfigFileSnapshot();
      expect(edited.config.gateway?.port).toBe(19187);
      if (typeof edited.raw !== "string") {
        throw new Error("Expected edited config bytes");
      }
      expect(baselineHash()).toBe(matches ? hashConfigRaw(edited.raw) : hashConfigRaw(verbose));
      await expectPromotion(io, edited, matches);
      if (matches) {
        fs.writeFileSync(configPath, "{ gateway: { mode: 123 } }\n");
        await expect(
          io.recoverConfigFromLastKnownGood({
            snapshot: await io.readConfigFileSnapshot(),
            reason: "test-recover-after-backup-rotation",
          }),
        ).resolves.toBe(true);
        await expectRaw(configPath, edited.raw);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "ignores a linked backup and continues to the next retained regular copy",
    async () => {
      const { configPath, env, io, root } = acceptedWriteFixture();
      const config = verboseConfig();
      const verbose = JSON.stringify(config, null, 10);
      fs.writeFileSync(configPath, verbose);
      await promoteCurrent(io);
      const deps = normalizeConfigIoDeps({ env, configPath, homedir: () => root });
      const compact = JSON.stringify(config);
      fs.writeFileSync(configPath, compact);
      fs.writeFileSync(`${configPath}.last-good`, `${verbose}\n`);
      fs.writeFileSync(`${configPath}.bak`, compact);
      const external = path.join(root, "previous.json");
      fs.writeFileSync(external, verbose);
      fs.symlinkSync(external, `${configPath}.bak.1`);
      const source = await io.readConfigFileSnapshot();
      const capture = () => captureConfigHealthBaselineForWrite(deps, configPath, source);
      const observe = () => {
        observeConfigSnapshotSync(deps, source);
        return readConfigHealthStateFromStore(deps).entries?.[configPath]?.lastKnownGood?.hash;
      };
      expect((await capture())?.preserveBaseline).toBe(true);
      expect(observe()).toBe(hashConfigRaw(verbose));
      fs.writeFileSync(`${configPath}.bak.2`, verbose);
      expect((await capture())?.preserveBaseline).toBe(false);
      expect(observe()).toBe(hashConfigRaw(compact));
      await expectRaw(external, verbose);
    },
  );

  it.each(["sync", "async"] as const)(
    "advances after reformatting with a stale last-good copy and matching backup (%s)",
    async (kind) => {
      const { configPath, env, io, root } = acceptedWriteFixture();
      const config = verboseConfig();
      const verbose = `${JSON.stringify(config, null, 10)}\n`;
      fs.writeFileSync(configPath, verbose);
      await promoteCurrent(io);
      fs.writeFileSync(`${configPath}.last-good`, "{}\n");
      fs.writeFileSync(`${configPath}.bak`, verbose);
      const compact = JSON.stringify(config);
      fs.writeFileSync(configPath, compact);
      const deps = normalizeConfigIoDeps({ env, configPath, homedir: () => root });
      const source = await io.readConfigFileSnapshot();
      if (kind === "sync") {
        observeConfigSnapshotSync(deps, source);
      } else {
        await observeConfigSnapshot(deps, source);
      }
      const entry = readConfigHealthStateFromStore(deps).entries?.[configPath];
      expect(entry?.lastKnownGood?.hash).toBe(hashConfigRaw(compact));
      expect(entry?.lastObservedSuspiciousSignature).toBeNull();
    },
  );

  const lostMarker = { before: "2026.11.7", after: "2026.11.7", accepted: false };
  it.each([
    { change: "model policy", ...lostMarker, migrations: { modelPolicyAllowlist: true } },
    { change: "workshop plugin", ...lostMarker, migrations: { skillWorkshopPlugin: true } },
    { change: "tool split", ...lostMarker, migrations: { skillLibraryToolSplit: true } },
    { change: "webhook migration", ...lostMarker, migrations: { webhookListeners: true } },
    { change: "forward edit", before: "2026.11.1", after: "2026.11.3", accepted: true },
    { change: "newer edit", before: "2026.11.7", after: "2026.12.21", accepted: true },
    { change: "legacy stamp lost", before: "2026.11.6", after: undefined, accepted: false },
    { change: "modern stamp lost", before: "2026.11.7", after: undefined, accepted: false },
    { change: "unstamped source", before: undefined, after: "2026.11.7", accepted: false },
    { change: "era changed", before: "2026.11.6", after: "2026.11.7", accepted: false },
    { change: "version lowered", before: "2099.1.1", after: "2026.12.21", accepted: false },
  ])("checks recovery metadata on compaction ($change)", async (testCase) => {
    const { before, after, accepted } = testCase;
    const migrations = "migrations" in testCase ? testCase.migrations : undefined;
    const { configPath, io } = acceptedWriteFixture();
    const config = verboseConfig();
    const verbose = JSON.stringify(
      { ...config, meta: before ? { lastTouchedVersion: before, migrations } : undefined },
      null,
      10,
    );
    const compact = JSON.stringify({
      ...config,
      meta: after ? { lastTouchedVersion: after } : undefined,
    });
    expect(Buffer.byteLength(compact)).toBeLessThan(Buffer.byteLength(verbose) / 2);
    fs.writeFileSync(configPath, verbose);
    await promoteCurrent(io);
    fs.writeFileSync(configPath, compact);
    const source = await io.readConfigFileSnapshot();
    expect(source.valid).toBe(true);
    await expectPromotion(io, source, accepted);
    await expectRaw(`${configPath}.last-good`, accepted ? compact : verbose);
  });

  it.each([true, false])(
    "checks utility separation during compaction (retained: %s)",
    async (retained) => {
      const { configPath, io } = acceptedWriteFixture();
      const settings = {
        ...verboseConfig(),
        agents: { defaults: { utilityModel: "local-fixture/small" } },
        models: {
          providers: { "local-fixture": { ...localProvider("small"), api: "openai-completions" } },
        },
      };
      const meta = { ...settings.meta, migrations: { utilityModelSeparation: true } };
      const verbose = JSON.stringify({ ...settings, meta }, null, 10);
      fs.writeFileSync(configPath, verbose);
      await promoteCurrent(io);
      const compact = JSON.stringify({ ...settings, meta: retained ? meta : settings.meta });
      expect(Buffer.byteLength(compact)).toBeLessThan(Buffer.byteLength(verbose) / 2);
      fs.writeFileSync(configPath, compact);
      const source = await io.readConfigFileSnapshot();
      expect(source.valid).toBe(true);
      expect(source.sourceConfig.meta?.migrations?.utilityModelSeparation).toBe(
        retained ? true : undefined,
      );
      await expectPromotion(io, source, retained);
      await expectRaw(`${configPath}.last-good`, retained ? compact : verbose);
    },
  );

  it.each([
    { model: {}, primary: undefined },
    { model: { primary: " " }, primary: undefined },
    { model: "", primary: undefined },
    { model: "local-fixture/next", primary: "local-fixture/next" },
  ])(
    "retains the recovery copy if compaction clears the model ($model)",
    async ({ model, primary }) => {
      const { configPath, io } = acceptedWriteFixture();
      const config = verboseConfig();
      const verbose = JSON.stringify(
        { ...config, agents: { defaults: { model: "local-fixture/chat" } } },
        null,
        10,
      );
      fs.writeFileSync(configPath, verbose);
      const original = await promoteCurrent(io);
      expect(resolveAgentModelPrimaryValue(original.config.agents?.defaults?.model)).toBe(
        "local-fixture/chat",
      );

      const compact = JSON.stringify({ ...config, agents: { defaults: { model } } });
      expect(Buffer.byteLength(compact)).toBeLessThan(Buffer.byteLength(verbose) / 2);
      fs.writeFileSync(configPath, compact);
      const source = await io.readConfigFileSnapshot();
      expect(source.valid).toBe(true);
      expect(resolveAgentModelPrimaryValue(source.config.agents?.defaults?.model)).toBe(primary);
      await expectPromotion(io, source, primary !== undefined);
      await expectRaw(`${configPath}.last-good`, primary ? compact : verbose);
    },
  );

  it.each(["section", "nested setting", "array item", "duplicate", "schema hint"] as const)(
    "checks for dropped settings on a valid compact rewrite (%s)",
    async (change) => {
      const { configPath, env, io, root } = acceptedWriteFixture();
      const config = {
        ...verboseConfig(),
        $schema: "https://example.org/config.schema.json",
        update: { channel: "stable", checkOnStart: false },
      };
      const telegram = config.channels.telegram;
      telegram.allowFrom.push("telegram:0");
      const verbose = JSON.stringify(config, null, 10);
      fs.writeFileSync(configPath, verbose);
      await promoteCurrent(io);

      const allowFrom =
        change === "array item" ? telegram.allowFrom.slice(1) : [...telegram.allowFrom];
      if (change === "duplicate") {
        allowFrom[0] = "telegram:1";
      }
      const compact = JSON.stringify({
        ...config,
        $schema: undefined,
        gateway: { ...config.gateway, port: 19187 },
        update: change === "section" ? undefined : config.update,
        channels: {
          telegram: {
            enabled: change === "nested setting" ? undefined : telegram.enabled,
            allowFrom,
          },
        },
      });
      expect(Buffer.byteLength(compact)).toBeLessThan(Buffer.byteLength(verbose) / 2);
      expect(Buffer.byteLength(compact)).toBeGreaterThan(
        Buffer.byteLength(JSON.stringify(config)) / 2,
      );
      fs.writeFileSync(configPath, compact);
      const source = await io.readConfigFileSnapshot();
      expect(source.valid).toBe(true);
      const deps = normalizeConfigIoDeps({ env, configPath, homedir: () => root });
      await observeConfigSnapshot(deps, source);
      const safe = change === "schema hint";
      const expected = safe ? compact : verbose;
      expect(readConfigHealthStateFromStore(deps).entries?.[configPath]?.lastKnownGood?.hash).toBe(
        hashConfigRaw(expected),
      );
      await expectPromotion(io, source, safe);
      await expectRaw(`${configPath}.last-good`, expected);
    },
  );

  it.each([
    { change: "reordered", values: '[{n:NaN},Infinity,"Infinity",Infinity]', accepted: true },
    { change: "string lost", values: "[Infinity,Infinity,Infinity,{n:NaN}]", accepted: false },
    {
      change: "duplicate lost",
      values: '["Infinity",Infinity,"Infinity",{n:NaN}]',
      accepted: false,
    },
    { change: "nested type", values: '["Infinity",Infinity,Infinity,{n:"NaN"}]', accepted: false },
  ])("counts typed JSON5 list entries on compaction ($change)", async ({ values, accepted }) => {
    const { configPath, io } = acceptedWriteFixture();
    const raw = (list: string, indent?: number) =>
      JSON.stringify(
        {
          ...verboseConfig(),
          agents: { entries: { main: { params: { values: "LIST" } } } },
        },
        null,
        indent,
      ).replace('"LIST"', list);
    const verbose = raw('["Infinity",Infinity,Infinity,{n:NaN}]', 10);
    const compact = raw(values);
    expect(Buffer.byteLength(compact)).toBeLessThan(Buffer.byteLength(verbose) / 2);
    fs.writeFileSync(configPath, verbose);
    const baseline = await promoteCurrent(io);
    expect(baseline.parsed).toMatchObject({
      agents: {
        entries: {
          main: { params: { values: ["Infinity", Infinity, Infinity, { n: Number.NaN }] } },
        },
      },
    });
    fs.writeFileSync(configPath, compact);
    const source = await io.readConfigFileSnapshot();
    expect(source.valid).toBe(true);
    expect(JSON.stringify(source.parsed).length).toBeGreaterThan(
      JSON.stringify(baseline.parsed).length / 2,
    );
    await expectPromotion(io, source, accepted);
    await expectRaw(`${configPath}.last-good`, accepted ? compact : verbose);
  });

  it.each([
    { change: "reordered", reasoning: true, accepted: true },
    { change: "missing field", reasoning: undefined, accepted: false },
    { change: "changed value", reasoning: false, accepted: false },
  ])("checks compacted list items after insertion ($change)", async ({ reasoning, accepted }) => {
    const { configPath, io } = acceptedWriteFixture();
    const primary = { id: "first", name: "First", reasoning: true };
    const other = { id: "next", name: "Next" };
    const provider = { baseUrl: "https://example.test/v1", api: "openai-completions" };
    const config = (models: (typeof other)[]) => ({
      ...verboseConfig(),
      models: { providers: { example: { ...provider, models } } },
    });
    const verbose = JSON.stringify(config([primary, other]), null, 10);
    fs.writeFileSync(configPath, verbose);
    await promoteCurrent(io);
    const edited = { reasoning, name: primary.name, id: primary.id };
    const compact = JSON.stringify(config([{ id: "new", name: "New" }, other, edited]));
    expect(Buffer.byteLength(compact)).toBeLessThan(Buffer.byteLength(verbose) / 2);
    fs.writeFileSync(configPath, compact);
    const source = await io.readConfigFileSnapshot();
    expect(source.valid).toBe(true);
    await expectPromotion(io, source, accepted);
    await expectRaw(`${configPath}.last-good`, accepted ? compact : verbose);
  });

  it.each([
    { change: "compact", accepted: true },
    { change: "reformatted", accepted: true },
    { change: "lost entry", accepted: false },
    { change: "lost entry after rotation", accepted: false, rotation: 1 },
    { change: "unmatched copy", accepted: false },
    { change: "rotated once", accepted: true, rotation: 1 },
    { change: "last retained copy", accepted: true, rotation: 4 },
    { change: "outside rotation", accepted: false, rotation: 5 },
  ])(
    "rechecks an inherited warning after an older writer's edit ($change)",
    async ({ change, accepted, rotation }) => {
      const { configPath, env, io, root } = acceptedWriteFixture();
      const config = verboseConfig();
      const verbose = JSON.stringify(config, null, 10);
      fs.writeFileSync(configPath, verbose);
      await promoteCurrent(io);
      const deps = normalizeConfigIoDeps({ env, configPath, homedir: () => root });
      const health = () => readConfigHealthStateFromStore(deps).entries?.[configPath];
      expect(health()?.lastKnownGood?.hash).toBe(hashConfigRaw(verbose));
      if (change.startsWith("lost entry")) {
        config.channels.telegram.allowFrom.pop();
      }
      const edited = JSON.stringify(
        { ...config, gateway: { ...config.gateway, port: 19187 } },
        null,
        change === "compact" ? 2 : 10,
      );
      expect(Buffer.byteLength(edited) < Buffer.byteLength(verbose) / 2).toBe(change === "compact");
      fs.writeFileSync(configPath, edited);
      if (rotation) {
        fs.writeFileSync(`${configPath}.bak`, JSON.stringify(config));
        fs.writeFileSync(`${configPath}.bak.${rotation}`, verbose);
      }
      const copy = change === "unmatched copy" || rotation ? `${verbose}\n` : verbose;
      if (copy !== verbose) {
        fs.writeFileSync(`${configPath}.last-good`, copy);
      }
      const signature = `${hashConfigRaw(edited)}:inherited-config-anomaly`;
      healthOwner.patchConfigHealthEntryToStore(deps, configPath, {
        lastObservedSuspiciousSignature: signature,
      });
      expect(health()?.lastObservedSuspiciousSignature).toBe(signature);
      const source = await io.readConfigFileSnapshot();
      expect(source.valid).toBe(true);
      expect(source.config.gateway?.port).toBe(19187);
      const capture = await captureConfigHealthBaselineForWrite(deps, configPath, source);
      expect(capture?.preserveBaseline).toBe(!accepted);
      observeConfigSnapshotSync(deps, source);
      expect(health()?.lastObservedSuspiciousSignature).toBe(accepted ? null : signature);
      expect(health()?.lastKnownGood?.hash).toBe(hashConfigRaw(accepted ? edited : verbose));
      await expectPromotion(io, source, accepted);
      await expectRaw(`${configPath}.last-good`, accepted ? edited : copy);
    },
  );

  it.each([
    { change: "retained", before: "full.json5", after: "full.json5", accepted: true },
    { change: "redirected", before: "full.json5", after: "empty.json5", accepted: false },
    {
      change: "reordered",
      before: ["full.json5", "override.json5"],
      after: ["override.json5", "full.json5"],
      accepted: false,
    },
  ])(
    "checks include references on compaction ($change)",
    async ({ change, before, after, accepted }) => {
      const { configPath, io } = acceptedWriteFixture();
      const file = (name: string) => path.join(path.dirname(configPath), name);
      seedConfig(file("full.json5"), {
        entries: { main: { name: "first" } },
        defaults: { workspace: "./primary" },
      });
      seedConfig(file("empty.json5"), {});
      seedConfig(file("override.json5"), { defaults: { workspace: "./override" } });
      const config = (include: string | string[]) => ({
        ...verboseConfig(),
        agents: { $include: include },
      });
      const verbose = JSON.stringify(config(before), null, 10);
      fs.writeFileSync(configPath, verbose);
      const healthy = await promoteCurrent(io);
      expect(healthy.config.agents?.entries?.main?.name).toBe("first");
      const compact = JSON.stringify(config(after));
      expect(Buffer.byteLength(compact)).toBeLessThan(Buffer.byteLength(verbose) / 2);
      fs.writeFileSync(configPath, compact);
      const source = await io.readConfigFileSnapshot();
      expect(source.valid).toBe(true);
      if (change === "reordered") {
        expect(source.config.agents?.defaults?.workspace).not.toBe(
          healthy.config.agents?.defaults?.workspace,
        );
      } else {
        expect(source.config.agents?.entries?.main?.name).toBe(accepted ? "first" : undefined);
      }
      await expectPromotion(io, source, accepted);
      await expectRaw(`${configPath}.last-good`, accepted ? compact : verbose);
    },
  );

  it.each([false, true])(
    "checks nested overrides beside an unchanged include (clear model: %s)",
    async (clear) => {
      const { configPath, io } = acceptedWriteFixture();
      const model = "local-fixture/chat";
      seedConfig(path.join(path.dirname(configPath), "agents.json5"), { defaults: { model } });
      const config = (workspace: string, clearModel = false) => ({
        ...verboseConfig(),
        agents: {
          $include: "agents.json5",
          defaults: { workspace, ...(clearModel ? { model: {} } : {}) },
        },
      });
      const verbose = JSON.stringify(config("./first"), null, 10);
      fs.writeFileSync(configPath, verbose);
      const healthy = await promoteCurrent(io);
      expect(resolveAgentModelPrimaryValue(healthy.config.agents?.defaults?.model)).toBe(model);
      const compact = JSON.stringify(config("./next", clear));
      expect(Buffer.byteLength(compact)).toBeLessThan(Buffer.byteLength(verbose) / 2);
      fs.writeFileSync(configPath, compact);
      const source = await io.readConfigFileSnapshot();
      expect(source.valid).toBe(true);
      expect(resolveAgentModelPrimaryValue(source.config.agents?.defaults?.model)).toBe(
        clear ? undefined : model,
      );
      await expectPromotion(io, source, !clear);
      await expectRaw(`${configPath}.last-good`, clear ? verbose : compact);
    },
  );

  it("keeps the raw size guard when a compact source fails validation", async () => {
    const { configPath, env, io, root } = acceptedWriteFixture();
    const config = verboseConfig();
    const verbose = JSON.stringify(config, null, 10);
    fs.writeFileSync(configPath, verbose);
    await promoteCurrent(io);
    const invalid = JSON.stringify({ ...config, gateway: { ...config.gateway, port: "invalid" } });
    expect(Buffer.byteLength(invalid)).toBeLessThan(Buffer.byteLength(verbose) / 2);
    fs.writeFileSync(configPath, invalid);
    const source = await io.readConfigFileSnapshot();
    expect(source.valid).toBe(false);
    const deps = normalizeConfigIoDeps({ env, configPath, homedir: () => root });
    await observeConfigSnapshot(deps, source);
    const entry = readConfigHealthStateFromStore(deps).entries?.[configPath];
    expect(entry?.lastObservedSuspiciousSignature).toContain("size-drop-vs-last-good:");
    const capture = await captureConfigHealthBaselineForWrite(deps, configPath, source);
    expect(capture?.preserveBaseline).toBe(true);
  });

  it("restores the inherited anomaly when a later accepted edit rolls back", async () => {
    const initial = createRecoveryBaselineConfig();
    await withTempHomeConfig(initial, async ({ configPath }) => {
      const io = createConfigIO({ observe: true });
      const healthy = await promoteCurrent(io);
      fs.writeFileSync(configPath, JSON.stringify({ gateway: { mode: "local", port: 18789 } }));
      const truncated = await io.readConfigFileSnapshot();
      await io.writeConfigFile(
        { ...truncated.config, gateway: { ...truncated.config.gateway, port: 19187 } },
        { baseSnapshot: truncated },
      );
      const edited = await io.readConfigFileSnapshot();
      await expectPromotion(io, edited, false);
      const acceptedRaw = fs.readFileSync(configPath, "utf8");
      const failure = new Error("synthetic overlay failure");
      const unsubscribe = registerFailingRuntimeOverlay(configPath, failure);
      try {
        setRuntimeConfigSnapshot(edited.config, edited.config);
        await expect(
          writeConfigFile({
            ...edited.config,
            gateway: { ...edited.config.gateway, port: 19188 },
          }),
        ).rejects.toMatchObject({
          name: "ConfigWritePostCommitError",
          rollbackStatus: "restored",
          cause: failure,
        });
      } finally {
        unsubscribe();
        resetConfigRuntimeState();
      }
      expect(fs.readFileSync(configPath, "utf8")).toBe(acceptedRaw);
      await expect(
        io.promoteConfigSnapshotToLastKnownGood(await io.readConfigFileSnapshot()),
      ).resolves.toBe(false);
      expect(fs.readFileSync(configPath + ".last-good", "utf8")).toBe(healthy.raw);
    });
  });

  it.each([false, true])(
    "restores the pre-write baseline on rollback (intervening read=%s)",
    async (interveningRead) => {
      const initialConfig = createRecoveryBaselineConfig();
      await withTempHomeConfig(initialConfig, async ({ home, configPath }) => {
        const lastGoodPath = `${configPath}.last-good`;
        const originalRaw = await fsp.readFile(configPath, "utf-8");
        const io = createConfigIO({ observe: false });
        const healthDeps = normalizeConfigIoDeps({
          env: io.env,
          homedir: () => home,
          logger: { warn: vi.fn(), error: vi.fn() },
        });
        const readLastKnownGood = () =>
          readConfigHealthStateFromStore(healthDeps).entries?.[configPath]?.lastKnownGood;

        await promoteCurrent(io);
        expect(fs.readFileSync(lastGoodPath, "utf8")).toBe(originalRaw);
        const baselineBefore = readLastKnownGood();
        expect(baselineBefore?.bytes).toBe(Buffer.byteLength(originalRaw, "utf-8"));

        const failure = new Error("synthetic overlay failure");
        const grown = grownConfig(initialConfig);
        expect(Buffer.byteLength(`${JSON.stringify(grown, null, 2)}\n`, "utf-8")).toBeGreaterThan(
          Buffer.byteLength(originalRaw, "utf-8") * 2,
        );

        let observedPublishedCandidate = false;
        const observePublishedConfig = () => {
          observedPublishedCandidate = true;
          const raw = fs.readFileSync(configPath, "utf-8");
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          observeConfigSnapshotSync(
            healthDeps,
            createSnapshot({ path: configPath, raw, sourceConfig: parsed }),
          );
        };
        const unsubscribe = registerFailingRuntimeOverlay(configPath, failure);
        try {
          setRuntimeConfigSnapshot(initialConfig, initialConfig);
          await expect(
            writeConfigFile(
              grown,
              interveningRead
                ? {
                    assertConfigPathForWrite: () => {
                      if (
                        !observedPublishedCandidate &&
                        fs.readFileSync(configPath, "utf-8") !== originalRaw
                      ) {
                        observePublishedConfig();
                      }
                    },
                  }
                : undefined,
            ),
          ).rejects.toMatchObject({
            name: "ConfigWritePostCommitError",
            rollbackStatus: "restored",
            cause: failure,
          });
        } finally {
          unsubscribe();
          resetConfigRuntimeState();
        }

        expect(observedPublishedCandidate).toBe(interveningRead);
        await expectRaw(configPath, originalRaw);
        const baselineAfter = readLastKnownGood();
        expect(baselineAfter?.hash).toBe(baselineBefore?.hash);
        expect(baselineAfter?.bytes).toBe(Buffer.byteLength(originalRaw, "utf-8"));

        await promoteCurrent(io);
        expect(fs.readFileSync(lastGoodPath, "utf8")).toBe(originalRaw);
      });
    },
  );
});
