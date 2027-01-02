import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import "../test-utils/prepare-compiled-subprocesses.js";
import { withPluginCohortConfigCapture } from "../config/plugin-cohort-recovery.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { pluginCohortPublicationContext } from "../infra/update-plugin-cohort-context.js";
import { assertPluginCohortDatabaseRestoreRecords } from "../infra/update-plugin-cohort-records.js";
import type { PluginCohortRecovery } from "../infra/update-plugin-cohort-schema.js";
import { createUpdateRun, getUpdateRun } from "../infra/update-run-ledger.js";
import * as recoveryStore from "../infra/update-run-recovery-store.js";
import { updateRunWarningMessages } from "../infra/update-run-step.js";
import { closeDefaultRetainedNativeWorkerSource } from "../infra/worker-native-lifecycle.js";
import {
  deleteConfigMachineState,
  writeConfigMachineState,
} from "../state/config-machine-state-write.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import * as recordCommit from "./install-record-commit.js";
import { hashJson } from "./installed-plugin-index-hash.js";
import { normalizeInstallRecordMap } from "./installed-plugin-index-install-records.js";
import {
  readPersistedInstalledPluginIndexInstallRecordsAsync,
  writePersistedInstalledPluginIndexInstallRecordsWithLease,
} from "./installed-plugin-index-records.js";
import { INSTALLED_PLUGIN_INDEX_STATE_KEY } from "./installed-plugin-index-row.js";
import {
  restorePersistedInstalledPluginIndexIfCurrent,
  refreshPersistedInstalledPluginIndexWithReceipt,
} from "./installed-plugin-index-store-write.js";
import { readPersistedInstalledPluginIndex } from "./installed-plugin-index-store.js";
import type { InstalledPluginIndex } from "./installed-plugin-index-types.js";
import { RETAINED_MANAGED_NPM_KEEP_FILES_REASON } from "./managed-npm-retention-contract.js";
import {
  clearRetainedManagedNpmInstallMarker,
  markRetainedManagedNpmInstall,
  resolveRetainedManagedNpmInstallMarkerPath,
} from "./managed-npm-retention.js";
import { preparePluginSourceSnapshot } from "./plugin-generation-worker.js";
import { withPluginLifecycleLeaseAsync } from "./plugin-lifecycle-lease.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { acquirePluginSourceSnapshot } from "./plugin-source-snapshot-artifact.js";
import { collectInstalledPluginSourceSnapshots } from "./plugin-source-snapshot-collection.js";
import type { PluginSourceSnapshotDescriptor } from "./plugin-source-snapshot.types.js";
import {
  readPersistedInstalledPluginIndexRowSync,
  seedInstalledPluginIndex,
} from "./test-helpers/installed-plugin-index.js";
import { writeManagedNpmPlugin } from "./test-helpers/managed-npm-plugin.js";
import { readPluginCohortArtifactPreimage } from "./update-cohort-artifacts.js";
import {
  beginUpdatePluginCohort,
  recordPluginCohortRetentionMarker,
  settleUpdatePluginCohort,
} from "./update-cohort-recovery.js";
import {
  config,
  fence,
  generation,
  type Generation,
  recoveryReservation,
  stagedArtifact,
  syntheticSnapshots,
} from "./update-cohort-recovery.test-support.js";

afterEach(() => vi.restoreAllMocks());

function updateVersions(state: OpenClawTestState) {
  return {
    from: { root: state.root, nodePath: process.execPath, version: "2026.10.9", buildId: "old" },
    to: { root: state.root, nodePath: process.execPath, version: "2026.10.10", buildId: "new" },
  };
}

async function beginPayloadRecovery(state: OpenClawTestState) {
  const { runId } = createUpdateRun({ trigger: "cli" }, { env: state.env });
  const pair = await beginUpdatePluginCohort({
    runId,
    installKey: state.root,
    env: state.env,
    fence,
    ...updateVersions(state),
  });
  return { runId, pair };
}

async function fixture(state: OpenClawTestState) {
  await state.writeConfig(config);
  const original = generation(state, "1.0.0");
  const middle = generation(state, "2.0.0");
  const latest = generation(state, "3.0.0");
  const laterPath = writeManagedNpmPlugin({
    stateDir: state.stateDir,
    packageName: "@example/later",
    pluginId: "later",
    version: "4.0.0",
  });
  const later: PluginInstallRecord = {
    source: "npm",
    spec: "@example/later@4.0.0",
    version: "4.0.0",
    installPath: laterPath,
  };
  const current = { fixture: latest.record, later };
  await seedInstalledPluginIndex(current, { config, env: state.env });
  const { runId } = createUpdateRun({ trigger: "cli" }, { env: state.env });
  const reservation = recoveryReservation(state, runId, updateVersions(state));
  const cohort: PluginCohortRecovery = {
    runId,
    transactionId: reservation.transactionId,
    revision: 0,
    disposition: "pending",
    installKey: state.root,
    priorArtifacts: [original, middle].map((artifact) => ({
      pluginId: "fixture",
      packageDir: artifact.packageDir,
      record: artifact.record,
      identity: artifact.identity,
      markerBefore: null,
      markerAfter: null,
    })),
    artifacts: [middle, latest].map((artifact) => stagedArtifact("fixture", artifact)),
    publications: [
      {
        kind: "records",
        records: [{ pluginId: "fixture", before: original.record, after: middle.record }],
      },
      {
        kind: "records",
        records: [{ pluginId: "fixture", before: middle.record, after: latest.record }],
      },
    ],
    settledPublications: 0,
  };
  const begin = () =>
    recoveryStore.beginPluginCohortRecovery(reservation, cohort, fence, { env: state.env });
  const settle = () =>
    settleUpdatePluginCohort({ runId, env: state.env, fence, action: "rollback" });
  const capture = <T>(operation: () => Promise<T>) =>
    withPluginCohortConfigCapture(
      {
        runId,
        installKey: cohort.installKey,
        env: state.env,
        assertCurrent: () => fence.assertCurrent(),
      },
      operation,
    );
  async function expectRollbackAfterReopen() {
    await closeOpenClawStateDatabaseAsync();
    await settle();
    expect(await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env })).toEqual({
      fixture: original.record,
      later,
    });
    expect(recoveryStore.loadPluginCohortRecovery(runId, { env: state.env })).toBeUndefined();
  }
  return {
    runId,
    original,
    middle,
    latest,
    later,
    current,
    cohort,
    begin,
    settle,
    capture,
    expectRollbackAfterReopen,
  };
}

it.each([false, true])(
  "restores the original record once without removed intermediate generations (latest removed=%s)",
  async (removeLatest) => {
    await withOpenClawTestState(
      { label: "cohort-cumulative-records", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const f = await fixture(state);
        f.begin();
        fs.rmSync(f.middle.npmRoot, { recursive: true });
        if (removeLatest) {
          fs.rmSync(f.latest.npmRoot, { recursive: true });
        }
        const commit = vi.spyOn(recordCommit, "commitPluginInstallRecordsOnly");
        const removePair = vi
          .spyOn(recoveryStore, "deletePluginCohortRecovery")
          .mockImplementationOnce(() => {
            throw new Error("settlement stopped after the atomic index restore");
          });
        await expect(f.settle()).rejects.toThrow(
          "settlement stopped after the atomic index restore",
        );
        expect(commit).toHaveBeenCalledTimes(1);
        expect(commit.mock.calls[0]?.[0].nextInstallRecords).toEqual({
          fixture: f.original.record,
          later: f.later,
        });
        expect(
          await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
        ).toEqual({
          fixture: f.original.record,
          later: f.later,
        });
        expect(
          recoveryStore.loadPluginCohortRecovery(f.runId, { env: state.env })?.cohort
            .settledPublications,
        ).toBe(2);
        await closeOpenClawStateDatabaseAsync();
        await f.settle();
        await f.settle();
        expect(commit).toHaveBeenCalledTimes(1);
        expect(removePair).toHaveBeenCalledTimes(2);
        expect(recoveryStore.loadPluginCohortRecovery(f.runId, { env: state.env })).toBeUndefined();
        expect(
          await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
        ).toEqual({
          fixture: f.original.record,
          later: f.later,
        });
      },
    );
  },
);

async function copiedStateFixture(state: OpenClawTestState, listed = false) {
  const previous = generation(state, "1.0.0");
  const next = generation(state, "2.0.0");
  const local: PluginInstallRecord = {
    source: "marketplace",
    version: "1.0.0",
    installPath: state.statePath("extensions", "local"),
  };
  fs.mkdirSync(local.installPath!, { recursive: true });
  const originalDir = path.join(state.root, "original");
  fs.cpSync(state.stateDir, originalDir, { recursive: true });
  const recordedInOriginal = (record: PluginInstallRecord) => ({
    ...record,
    installPath: path.join(originalDir, path.relative(state.stateDir, record.installPath!)),
  });
  const { digests, descriptor } = syntheticSnapshots(state, "fixture");
  previous.record.sourceSnapshotDigests = { fixture: digests };
  const stored = {
    fixture: recordedInOriginal(previous.record),
    local: recordedInOriginal(local),
  };
  const stateConfig = listed
    ? { plugins: { ...config.plugins, load: { paths: [stored.fixture.installPath] } } }
    : config;
  await state.writeConfig(stateConfig);
  await seedInstalledPluginIndex(stored, {
    config: stateConfig,
    env: state.env,
    sourceSnapshots: [
      {
        pluginId: "fixture",
        installOwner: "fixture",
        rootDir: stored.fixture.installPath,
        descriptor: descriptor({ ...previous, record: stored.fixture }),
      },
    ],
  });
  fs.mkdirSync(path.join(originalDir, "state"), { recursive: true });
  fs.writeFileSync(path.join(originalDir, "state", "openclaw.sqlite"), "");
  return {
    previous,
    next,
    stored,
    stateConfig,
    current: { fixture: listed ? stored.fixture : previous.record, local },
  };
}

function beginEarlierVersionRecovery(
  state: OpenClawTestState,
  record: PluginInstallRecord & { installPath: string },
  artifacts: PluginCohortRecovery["artifacts"] = [],
  installation?: Parameters<typeof recoveryReservation>[3],
): string {
  const { runId } = createUpdateRun({ trigger: "cli" }, { env: state.env });
  const reservation = recoveryReservation(state, runId, updateVersions(state), installation);
  recoveryStore.beginPluginCohortRecovery(
    reservation,
    {
      runId,
      transactionId: reservation.transactionId,
      revision: 0,
      disposition: "pending",
      installKey: state.root,
      priorArtifacts: [
        {
          pluginId: "fixture",
          packageDir: record.installPath,
          record,
          identity: readPluginCohortArtifactPreimage(record.installPath),
          markerBefore: null,
          markerAfter: null,
        },
      ],
      artifacts,
      publications: [],
      settledPublications: 0,
    },
    fence,
    { env: state.env },
  );
  return runId;
}

const earlierVersion = "an earlier version";
const thisVersion = "this version";
it.each([
  { startedBy: earlierVersion, installedBy: thisVersion, databaseRestored: false, listed: false },
  { startedBy: earlierVersion, installedBy: thisVersion, databaseRestored: false, listed: true },
  { startedBy: earlierVersion, installedBy: thisVersion, databaseRestored: true, listed: true },
  {
    startedBy: earlierVersion,
    installedBy: earlierVersion,
    databaseRestored: false,
    listed: false,
  },
  { startedBy: earlierVersion, installedBy: earlierVersion, databaseRestored: true, listed: false },
  { startedBy: thisVersion, installedBy: thisVersion, databaseRestored: true, listed: false },
  { startedBy: thisVersion, installedBy: thisVersion, databaseRestored: false, listed: true },
])(
  "rolls back a copied state (started by $startedBy, installed by $installedBy, database restored=$databaseRestored, listed=$listed)",
  async ({ startedBy, installedBy, databaseRestored, listed }) => {
    await withOpenClawTestState(
      { label: "cohort-copied-state", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const { previous, next, stored, current, stateConfig } = await copiedStateFixture(
          state,
          listed,
        );
        const readRow = () =>
          readPersistedInstalledPluginIndexRowSync({ env: state.env })!.value_json;
        const installed = (row: string) => {
          const index: InstalledPluginIndex = JSON.parse(row).index;
          return {
            installRecords: index.installRecords,
            plugins: index.plugins.map(
              ({ pluginId, rootDir, installRecordHash, sourceSnapshot }) => ({
                pluginId,
                rootDir,
                installRecordHash,
                sourceSnapshot,
              }),
            ),
          };
        };
        const readRecords = () =>
          readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env });

        const artifacts = [stagedArtifact("fixture", next)];
        let runId: string;
        if (startedBy === thisVersion) {
          const started = await beginPayloadRecovery(state);
          runId = started.runId;
          expect(installed(readRow()).installRecords).toEqual(current);
          expect(started.pair.cohort.priorArtifacts).toMatchObject([
            { packageDir: current.fixture.installPath, record: current.fixture },
          ]);
          recoveryStore.writePluginCohortRecovery(
            started.pair,
            { ...started.pair.cohort, artifacts },
            fence,
            { env: state.env },
          );
        } else {
          runId = beginEarlierVersionRecovery(state, stored.fixture, artifacts);
        }
        const baseline = readRow();
        const loadCohort = () => recoveryStore.loadPluginCohortRecovery(runId, { env: state.env })!;
        const { priorArtifacts } = loadCohort().cohort;

        expect(await readRecords()).toEqual(current);
        await refreshPersistedInstalledPluginIndexWithReceipt({
          reason: "source-changed",
          env: state.env,
          config: stateConfig,
        });
        await withPluginCohortConfigCapture(
          {
            runId,
            installKey: state.root,
            env: state.env,
            assertCurrent: () => fence.assertCurrent(),
          },
          () =>
            recordCommit.commitPluginInstallRecordsOnly({
              nextInstallRecords: { ...current, fixture: next.record },
              nextConfig: stateConfig,
            }),
        );
        expect(await readRecords()).toEqual({ ...current, fixture: next.record });
        if (installedBy === earlierVersion) {
          const pair = loadCohort();
          recoveryStore.writePluginCohortRecovery(pair, { ...pair.cohort, priorArtifacts }, fence, {
            env: state.env,
          });
          await clearRetainedManagedNpmInstallMarker(previous.packageDir);
        }
        const { publications } = loadCohort().cohort;
        expect(() =>
          assertPluginCohortDatabaseRestoreRecords(publications, baseline, readRow()),
        ).not.toThrow();

        if (databaseRestored) {
          writeConfigMachineState(INSTALLED_PLUGIN_INDEX_STATE_KEY, JSON.parse(baseline), {
            env: state.env,
          });
          clearPluginMetadataLifecycleCaches();
        }
        const warnings: string[] = [];
        await settleUpdatePluginCohort({
          runId,
          env: state.env,
          fence,
          action: "rollback",
          onLaterDecisionsKept: (warning) => warnings.push(warning),
        });
        expect(warnings).toEqual([]);
        expect(await readRecords()).toEqual(current);
        expect(installed(readRow())).toEqual(installed(baseline));
        for (const packageDir of [previous.packageDir, stored.fixture.installPath]) {
          expect(fs.existsSync(resolveRetainedManagedNpmInstallMarkerPath(packageDir))).toBe(false);
        }

        await seedInstalledPluginIndex(current, { config: stateConfig, env: state.env });
        expect(installed(readRow()).installRecords).toEqual(current);
      },
    );
  },
);

const unparsedIndex = "its index cannot be parsed";
const sameDatabase = "a pending update names its database by another path";
it.each([unparsedIndex, "another update is pending", sameDatabase])(
  "journals a copied state's records as saved when %s",
  async (reason) => {
    await withOpenClawTestState(
      { label: "cohort-copied-metadata", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const { stored } = await copiedStateFixture(state);
        if (reason === unparsedIndex) {
          writeConfigMachineState(
            INSTALLED_PLUGIN_INDEX_STATE_KEY,
            { revision: 1, index: { version: 999, installRecords: stored } },
            { env: state.env },
          );
        } else {
          const stateDir =
            reason === sameDatabase ? path.join(state.root, "mount") : state.stateDir;
          fs.mkdirSync(path.join(stateDir, "state"), { recursive: true });
          if (reason === sameDatabase) {
            const database = path.join("state", "openclaw.sqlite");
            fs.linkSync(state.statePath(database), path.join(stateDir, database));
          }
          beginEarlierVersionRecovery(state, stored.fixture, [], { ...state, stateDir });
        }
        const readRow = () =>
          readPersistedInstalledPluginIndexRowSync({ env: state.env })!.value_json;
        const saved = readRow();

        const { pair } = await beginPayloadRecovery(state);
        expect(pair.cohort.priorArtifacts).toMatchObject([
          { packageDir: stored.fixture.installPath, record: stored.fixture, markerAfter: null },
        ]);
        expect(readRow()).toBe(saved);
      },
    );
  },
);

it.each(["still there", "gone"])(
  "saves a copied state's own paths when it was copied during an update of the original, which is %s",
  async (original) => {
    await withOpenClawTestState(
      { label: "cohort-copied-journal", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const { stored, current, stateConfig } = await copiedStateFixture(state);
        const stateDir = path.join(state.root, "original");
        const configPath = path.join(stateDir, "openclaw.json");
        beginEarlierVersionRecovery(state, stored.fixture, [], { stateDir, configPath });
        if (original === "gone") {
          fs.rmSync(stateDir, { recursive: true });
        }

        await refreshPersistedInstalledPluginIndexWithReceipt({
          reason: "source-changed",
          env: state.env,
          config: stateConfig,
        });
        const row = readPersistedInstalledPluginIndexRowSync({ env: state.env });
        expect(JSON.parse(row!.value_json).index.installRecords).toEqual(current);

        const { pair } = await beginPayloadRecovery(state);
        expect(pair.cohort.priorArtifacts).toMatchObject([
          { packageDir: current.fixture.installPath, record: current.fixture },
        ]);
      },
    );
  },
);

it.each(["is missing", "cannot be read"])(
  "keeps a copied state's records as saved while the recovery entry of a pending update %s",
  async (entry) => {
    await withOpenClawTestState(
      { label: "cohort-unknown-journal", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const { stored, stateConfig } = await copiedStateFixture(state);
        const stateDir = path.join(state.root, "original");
        const configPath = path.join(stateDir, "openclaw.json");
        const installation = { stateDir, configPath };
        const runId = beginEarlierVersionRecovery(state, stored.fixture, [], installation);
        const key = `update.recovery.${runId}`;
        if (entry === "is missing") {
          deleteConfigMachineState(key, { env: state.env });
        } else {
          writeConfigMachineState(key, "unreadable", { env: state.env });
        }

        await refreshPersistedInstalledPluginIndexWithReceipt({
          reason: "source-changed",
          env: state.env,
          config: stateConfig,
        });
        const row = readPersistedInstalledPluginIndexRowSync({ env: state.env });
        expect(JSON.parse(row!.value_json).index.installRecords).toEqual(stored);
      },
    );
  },
);

it("collects unpublished snapshots without retiring an unrelated saved cohort", async () => {
  await withOpenClawTestState(
    { label: "cohort-unpublished-snapshot", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const f = await fixture(state);
      const snapshot = await preparePluginSourceSnapshot({
        stateDir: state.stateDir,
        rootDir: f.latest.packageDir,
      });
      try {
        const descriptor = await snapshot.publish({
          installRecordHash: hashJson(
            normalizeInstallRecordMap({ fixture: f.latest.record }).fixture,
          ),
          contentDigest: snapshot.contentDigest,
          dependencyClosureDigest: snapshot.dependencyClosureDigest,
          buildResolutionDigest: "build-resolution",
        });
        await snapshot.disposeAsync();
        const pair = f.begin();
        await collectInstalledPluginSourceSnapshots(state.stateDir, [descriptor]);
        expect(fs.existsSync(descriptor.artifact.path)).toBe(false);
        expect(
          (await readPersistedInstalledPluginIndex({ env: state.env }))?.retiredSourceSnapshots ??
            [],
        ).not.toContainEqual({ ...descriptor, installedRevision: 0 });
        expect(recoveryStore.loadPluginCohortRecovery(f.runId, { env: state.env })).toEqual(pair);
      } finally {
        await snapshot.disposeAsync();
        await closeDefaultRetainedNativeWorkerSource();
      }
    },
  );
});

it.each(["records", "same-record", "successor"] as const)(
  "restores exact snapshot metadata through cohort rollback (%s)",
  async (mode) => {
    await withOpenClawTestState(
      { label: "cohort-source-snapshots", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const f = await fixture(state);
        const { digests, descriptor } = syntheticSnapshots(state, "fixture");
        const recordHash = (record: PluginInstallRecord) =>
          hashJson(normalizeInstallRecordMap({ fixture: record }).fixture);
        for (const installed of [f.original, f.middle, f.latest]) {
          installed.record.sourceSnapshotDigests = { fixture: digests };
        }
        const current = await refreshPersistedInstalledPluginIndexWithReceipt({
          reason: "source-changed",
          env: state.env,
          config,
          installRecords: f.current,
          sourceSnapshots: [
            {
              pluginId: "fixture",
              installOwner: "fixture",
              rootDir: f.latest.packageDir,
              descriptor: descriptor(f.latest, 3),
            },
          ],
        });
        const latestDescriptor = {
          ...descriptor(f.latest, 3),
          installedRevision: current.revision,
        };
        let originalDescriptor = descriptor(mode === "same-record" ? f.latest : f.original, 1);
        if (mode === "records") {
          const snapshot = await preparePluginSourceSnapshot({
            stateDir: state.stateDir,
            rootDir: f.original.packageDir,
          });
          try {
            f.original.record.sourceSnapshotDigests = {
              fixture: {
                contentDigest: snapshot.contentDigest,
                dependencyClosureDigest: snapshot.dependencyClosureDigest,
              },
            };
            originalDescriptor = {
              ...(await snapshot.publish({
                installRecordHash: recordHash(f.original.record),
                contentDigest: snapshot.contentDigest,
                dependencyClosureDigest: snapshot.dependencyClosureDigest,
                buildResolutionDigest: "build-resolution",
              })),
              installedRevision: 1,
            };
          } finally {
            await snapshot.disposeAsync();
          }
        }
        const metadata = (
          installed: Generation,
          sourceSnapshot: PluginSourceSnapshotDescriptor,
        ) => ({
          installOwner: "fixture",
          rootDir: installed.packageDir,
          installRecordHash: recordHash(installed.record),
          sourceSnapshot,
        });
        const middleDescriptor = descriptor(f.middle, 2);
        const publication = (
          before: Generation,
          beforeSnapshot: PluginSourceSnapshotDescriptor,
          after: Generation,
          afterSnapshot: PluginSourceSnapshotDescriptor,
        ) => ({
          kind: "records" as const,
          records:
            before === after
              ? []
              : [{ pluginId: "fixture", before: before.record, after: after.record }],
          sourceSnapshots: [
            {
              pluginId: "fixture",
              before: metadata(before, beforeSnapshot),
              after: metadata(after, afterSnapshot),
            },
          ],
        });
        f.cohort.publications =
          mode === "same-record"
            ? [publication(f.latest, originalDescriptor, f.latest, latestDescriptor)]
            : [
                publication(f.original, originalDescriptor, f.middle, middleDescriptor),
                publication(f.middle, middleDescriptor, f.latest, latestDescriptor),
              ];
        f.begin();
        if (mode === "records") {
          await f.capture(() => collectInstalledPluginSourceSnapshots(state.stateDir));
          expect(fs.existsSync(originalDescriptor.artifact.path)).toBe(true);
        }
        if (mode === "successor") {
          await refreshPersistedInstalledPluginIndexWithReceipt({
            reason: "source-changed",
            env: state.env,
            config,
            installRecords: f.current,
            sourceSnapshots: [
              {
                pluginId: "fixture",
                installOwner: "fixture",
                rootDir: f.latest.packageDir,
                descriptor: { ...latestDescriptor, generation: "independent" },
              },
            ],
          });
          await f.settle();
          expect(
            (await readPersistedInstalledPluginIndex({ env: state.env }))?.plugins.find(
              (plugin) => plugin.pluginId === "fixture",
            )?.sourceSnapshot,
          ).toMatchObject({ generation: "independent" });
          expect(
            await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
          ).toEqual(f.current);
          expect(
            recoveryStore.loadPluginCohortRecovery(f.runId, { env: state.env }),
          ).toBeUndefined();
          expect(
            updateRunWarningMessages(getUpdateRun(f.runId, { env: state.env })?.steps ?? []),
          ).toEqual([expect.stringContaining("plugin fixture source snapshot")]);
        } else {
          await f.settle();
          expect(
            (await readPersistedInstalledPluginIndex({ env: state.env }))?.plugins.find(
              (plugin) => plugin.pluginId === "fixture",
            )?.sourceSnapshot,
          ).toEqual(originalDescriptor);
          if (mode === "records") {
            const reader = await acquirePluginSourceSnapshot({
              stateDir: state.stateDir,
              descriptor: originalDescriptor,
              assertCurrent: () => fence.assertCurrent(),
            });
            try {
              expect(
                JSON.parse(fs.readFileSync(path.join(reader.rootDir, "package.json"), "utf8")),
              ).toMatchObject({ version: "1.0.0" });
            } finally {
              reader.release();
            }
          }
        }
      },
    );
  },
);

it("refuses a corrupt publication chain before cumulative index restore", async () => {
  await withOpenClawTestState(
    { label: "cohort-conflicting-records", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const f = await fixture(state);
      f.cohort.publications[1] = {
        kind: "records",
        records: [
          {
            pluginId: "fixture",
            before: { ...f.middle.record, version: "independent" },
            after: f.latest.record,
          },
        ],
      };
      f.begin();
      const commit = vi.spyOn(recordCommit, "commitPluginInstallRecordsOnly");
      await expect(f.settle()).rejects.toThrow("between update publications");
      expect(commit).not.toHaveBeenCalled();
      expect(
        await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
      ).toEqual(f.current);
      expect(recoveryStore.loadPluginCohortRecovery(f.runId, { env: state.env })).toBeDefined();
    },
  );
});

it.each(["install record", "package files"] as const)(
  "keeps later %s, restores matching ones and completes rollback",
  async (laterChange) => {
    await withOpenClawTestState(
      { label: "cohort-later-record", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const f = await fixture(state);
        const local = (name: string): PluginInstallRecord => {
          const installPath = state.statePath(name);
          fs.mkdirSync(installPath, { recursive: true });
          return { source: "path", installPath, sourcePath: installPath };
        };
        const localBefore = local("local-before");
        const localAfter = local("local-after");
        f.cohort.publications.push({
          kind: "records",
          records: [{ pluginId: "local", before: localBefore, after: localAfter }],
        });
        f.begin();
        const independent =
          laterChange === "install record"
            ? { ...f.latest.record, version: "independent" }
            : f.latest.record;
        if (laterChange === "package files") {
          fs.appendFileSync(path.join(f.latest.packageDir, "package.json"), "\n");
        }
        await seedInstalledPluginIndex(
          { fixture: independent, later: f.later, local: localAfter },
          { config, env: state.env },
        );
        const warnings: string[] = [];
        await settleUpdatePluginCohort({
          runId: f.runId,
          env: state.env,
          fence,
          action: "rollback",
          onLaterDecisionsKept: (warning) => warnings.push(warning),
        });
        expect(
          await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
        ).toEqual({ fixture: independent, later: f.later, local: localBefore });
        expect(recoveryStore.loadPluginCohortRecovery(f.runId, { env: state.env })).toBeUndefined();
        expect(warnings).toEqual([expect.stringContaining(`plugin fixture ${laterChange}`)]);
        expect(
          updateRunWarningMessages(getUpdateRun(f.runId, { env: state.env })?.steps ?? []),
        ).toEqual(warnings);
      },
    );
  },
);

it("retires an inactive intermediate generation instead of making it discoverable after rollback", async () => {
  await withOpenClawTestState(
    { label: "cohort-intermediate-retention", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const f = await fixture(state);
      f.begin();
      await f.capture(async () => {
        const context = pluginCohortPublicationContext.getStore();
        if (!context) {
          throw new Error("Plugin cohort capture is missing");
        }
        await markRetainedManagedNpmInstall({
          packageDir: f.middle.packageDir,
          pluginId: "fixture",
          reason: RETAINED_MANAGED_NPM_KEEP_FILES_REASON,
          beforeWrite: (contents) =>
            recordPluginCohortRetentionMarker(context, f.middle.packageDir, contents),
        });
      });
      await f.settle();
      await f.settle();
      expect(
        await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
      ).toEqual({
        fixture: f.original.record,
        later: f.later,
      });
      expect(
        JSON.parse(
          fs.readFileSync(resolveRetainedManagedNpmInstallMarkerPath(f.middle.packageDir), "utf8"),
        ).reason,
      ).toBe("replaced-by-managed-npm-generation-update");
    },
  );
});

it("reopens a cohort after tentative index publication and owned config compensation", async () => {
  await withOpenClawTestState(
    { label: "cohort-index-compensation", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const f = await fixture(state);
      f.begin();
      const refusal = new Error("configuration publication refused");
      await f.capture(async () => {
        await expect(
          recordCommit.commitPluginInstallRecordsWithConfig({
            previousInstallRecords: f.current,
            nextInstallRecords: { ...f.current, fixture: f.middle.record },
            nextConfig: { ...config, gateway: { mode: "local" } },
            writeOptions: {
              beforeCommit: () => {
                throw refusal;
              },
            },
          }),
        ).rejects.toBe(refusal);
      });
      expect(
        await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
      ).toEqual(f.current);
      const publications = recoveryStore
        .loadPluginCohortRecovery(f.runId, { env: state.env })
        ?.cohort.publications.filter((publication) => publication.kind === "records");
      expect(publications?.slice(-2)).toEqual([
        {
          kind: "records",
          records: [{ pluginId: "fixture", before: f.latest.record, after: f.middle.record }],
        },
        {
          kind: "records",
          records: [{ pluginId: "fixture", before: f.middle.record, after: f.latest.record }],
        },
      ]);
      await f.expectRollbackAfterReopen();
    },
  );
});

it("restores valid install records when the prior index metadata requires regeneration", async () => {
  await withOpenClawTestState(
    { label: "cohort-index-metadata", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const f = await fixture(state);
      f.begin();
      writeConfigMachineState(
        INSTALLED_PLUGIN_INDEX_STATE_KEY,
        { revision: 1, index: { version: 999, installRecords: f.current } },
        { env: state.env },
      );
      await f.capture(() =>
        withPluginLifecycleLeaseAsync({ env: state.env }, (lease) =>
          writePersistedInstalledPluginIndexInstallRecordsWithLease(
            { ...f.current, fixture: f.middle.record },
            { config, env: state.env, lease },
          ),
        ),
      );
      await f.expectRollbackAfterReopen();
    },
  );
});

it("journals owned index-row deletion before reopening cumulative cohort recovery", async () => {
  await withOpenClawTestState(
    { label: "cohort-index-deletion", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const f = await fixture(state);
      f.begin();
      await f.capture(() =>
        withPluginLifecycleLeaseAsync({ env: state.env }, async (lease) => {
          const receipt = await writePersistedInstalledPluginIndexInstallRecordsWithLease(
            f.current,
            {
              config,
              env: state.env,
              lease,
            },
          );
          expect(
            await restorePersistedInstalledPluginIndexIfCurrent(null, receipt.revision, {
              env: state.env,
              lease,
            }),
          ).toBe(true);
        }),
      );
      expect(
        await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
      ).toBeNull();
      const publications = recoveryStore
        .loadPluginCohortRecovery(f.runId, { env: state.env })
        ?.cohort.publications.filter((publication) => publication.kind === "records");
      expect(publications?.at(-1)).toEqual({
        kind: "records",
        records: [
          { pluginId: "fixture", before: f.latest.record },
          { pluginId: "later", before: f.later },
        ],
      });
      await f.expectRollbackAfterReopen();
    },
  );
});

it.each(["replacement-active", "database-restored", "later-payload"] as const)(
  "preserves an originally missing npm payload baseline (%s)",
  async (stateAtRecovery) => {
    await withOpenClawTestState(
      { label: "cohort-original-absence", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        await state.writeConfig(config);
        const original = generation(state, "1.0.0");
        await seedInstalledPluginIndex({ fixture: original.record }, { config, env: state.env });
        fs.rmSync(original.npmRoot, { recursive: true });
        const { runId, pair } = await beginPayloadRecovery(state);
        expect(pair.cohort.priorArtifacts).toEqual([
          {
            pluginId: "fixture",
            packageDir: original.packageDir,
            record: original.record,
            identity: null,
            markerBefore: null,
            markerAfter: null,
          },
        ]);
        const repaired = generation(state, "2.0.0");
        await markRetainedManagedNpmInstall({
          packageDir: repaired.packageDir,
          pluginId: "fixture",
          reason: RETAINED_MANAGED_NPM_KEEP_FILES_REASON,
        });
        const markerPath = resolveRetainedManagedNpmInstallMarkerPath(repaired.packageDir);
        recoveryStore.writePluginCohortRecovery(
          pair,
          {
            ...pair.cohort,
            artifacts: [
              {
                ...stagedArtifact("fixture", repaired),
                markerAfter: fs.readFileSync(markerPath, "utf8"),
              },
            ],
            publications: [
              {
                kind: "records",
                records: [{ pluginId: "fixture", before: original.record, after: repaired.record }],
              },
            ],
          },
          fence,
          { env: state.env },
        );
        const current = stateAtRecovery === "database-restored" ? original.record : repaired.record;
        await seedInstalledPluginIndex({ fixture: current }, { config, env: state.env });
        if (stateAtRecovery === "later-payload") {
          fs.mkdirSync(original.packageDir, { recursive: true });
          fs.writeFileSync(
            path.join(original.packageDir, "package.json"),
            '{"version":"independent"}',
          );
          await settleUpdatePluginCohort({ runId, env: state.env, fence, action: "rollback" });
          expect(
            await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
          ).toEqual({
            fixture: repaired.record,
          });
          expect(fs.readFileSync(path.join(original.packageDir, "package.json"), "utf8")).toBe(
            '{"version":"independent"}',
          );
          expect(recoveryStore.loadPluginCohortRecovery(runId, { env: state.env })).toBeUndefined();
          expect(
            updateRunWarningMessages(getUpdateRun(runId, { env: state.env })?.steps ?? []),
          ).toEqual([expect.stringContaining("plugin fixture original package files")]);
        } else {
          await settleUpdatePluginCohort({ runId, env: state.env, fence, action: "rollback" });
          expect(
            await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
          ).toEqual({
            fixture: original.record,
          });
          expect(fs.existsSync(original.packageDir)).toBe(false);
          expect(JSON.parse(fs.readFileSync(markerPath, "utf8")).reason).toBe(
            "replaced-by-managed-npm-generation-update",
          );
          expect(recoveryStore.loadPluginCohortRecovery(runId, { env: state.env })).toBeUndefined();
        }
      },
    );
  },
);

it("keeps a damaged npm payload without package.json as its rollback baseline", async () => {
  await withOpenClawTestState(
    { label: "cohort-damaged-payload", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      await state.writeConfig(config);
      const original = generation(state, "1.0.0");
      await seedInstalledPluginIndex({ fixture: original.record }, { config, env: state.env });
      fs.rmSync(path.join(original.packageDir, "package.json"));
      const saved = readPersistedInstalledPluginIndexRowSync({ env: state.env });
      const { runId, pair } = await beginPayloadRecovery(state);
      expect(readPersistedInstalledPluginIndexRowSync({ env: state.env })).toEqual(saved);
      const damaged = { ...original.identity, manifestSha256: null };
      expect(pair.cohort.priorArtifacts).toMatchObject([
        { pluginId: "fixture", packageDir: original.packageDir, identity: damaged },
      ]);
      const repaired = generation(state, "2.0.0");
      recoveryStore.writePluginCohortRecovery(
        pair,
        {
          ...pair.cohort,
          artifacts: [stagedArtifact("fixture", repaired)],
          publications: [
            {
              kind: "records",
              records: [{ pluginId: "fixture", before: original.record, after: repaired.record }],
            },
          ],
        },
        fence,
        { env: state.env },
      );
      await seedInstalledPluginIndex({ fixture: repaired.record }, { config, env: state.env });
      await settleUpdatePluginCohort({ runId, env: state.env, fence, action: "rollback" });
      expect(
        await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
      ).toEqual({
        fixture: original.record,
      });
      expect(fs.existsSync(path.join(original.packageDir, "package.json"))).toBe(false);
      expect(recoveryStore.loadPluginCohortRecovery(runId, { env: state.env })).toBeUndefined();
    },
  );
});
