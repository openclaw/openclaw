import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import "../test-utils/prepare-compiled-subprocesses.js";
import { getUpdateRun, createUpdateRun } from "../infra/update-run-ledger.js";
import * as recoveryStore from "../infra/update-run-recovery-store.js";
import { updateRunWarningMessages } from "../infra/update-run-step.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "./installed-plugin-index-records.js";
import { refreshPersistedInstalledPluginIndexWithReceipt } from "./installed-plugin-index-store-write.js";
import { readPersistedInstalledPluginIndex } from "./installed-plugin-index-store.js";
import type { PluginSourceSnapshotDescriptor } from "./plugin-source-snapshot.types.js";
import { seedInstalledPluginIndex } from "./test-helpers/installed-plugin-index.js";
import { readPluginCohortPublishedArtifactIdentity } from "./update-cohort-artifacts.js";
import { settleUpdatePluginCohort } from "./update-cohort-recovery.js";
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

async function beginOwnerCohortRecovery(
  state: OpenClawTestState,
  original: Generation,
  latest: Generation,
  plugins: readonly string[],
  descriptor: ReturnType<typeof syntheticSnapshots>["descriptor"],
) {
  const publish = (pluginIds: readonly string[], describe: () => PluginSourceSnapshotDescriptor) =>
    refreshPersistedInstalledPluginIndexWithReceipt({
      reason: "source-changed",
      env: state.env,
      config,
      installRecords: { "package-owner": latest.record },
      sourceSnapshots: pluginIds.map((pluginId) => ({
        pluginId,
        installOwner: "package-owner",
        rootDir: latest.packageDir,
        descriptor: describe(),
      })),
    });
  const published = await publish(plugins, () => descriptor(latest));
  const snapshot = (installed: Generation, installedRevision: number) => {
    const sourceSnapshot = descriptor(installed, installedRevision);
    return {
      installOwner: "package-owner",
      rootDir: installed.packageDir,
      installRecordHash: sourceSnapshot.installRecordHash,
      sourceSnapshot,
    };
  };
  const sourceSnapshots = plugins.map((pluginId) => ({
    pluginId,
    before: snapshot(original, 1),
    after: snapshot(latest, published.revision),
  }));
  const { runId } = createUpdateRun({ trigger: "cli" }, { env: state.env });
  const reservation = recoveryReservation(state, runId, {
    from: { root: state.root, nodePath: process.execPath, version: "1", buildId: "old" },
    to: { root: state.root, nodePath: process.execPath, version: "2", buildId: "new" },
  });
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
          pluginId: "package-owner",
          packageDir: original.packageDir,
          record: original.record,
          identity: original.identity,
          markerBefore: null,
          markerAfter: null,
        },
      ],
      artifacts: [stagedArtifact("package-owner", latest)],
      publications: [
        {
          kind: "records",
          records: [{ pluginId: "package-owner", before: original.record, after: latest.record }],
          sourceSnapshots,
        },
      ],
      settledPublications: 0,
    },
    fence,
    { env: state.env },
  );
  return { runId, publish };
}

it.each(["install record", "source snapshot"] as const)(
  "keeps a later installation %s together with its plugin's other state",
  async (laterChange) => {
    await withOpenClawTestState(
      { label: "cohort-owner-key", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        await state.writeConfig(config);
        const original = generation(state, "1.0.0", "demo");
        const latest = generation(state, "2.0.0", "demo");
        const { digests, descriptor } = syntheticSnapshots(state, "package-owner");
        for (const installed of [original, latest]) {
          installed.record.sourceSnapshotDigests = { demo: digests };
        }
        const { runId, publish } = await beginOwnerCohortRecovery(
          state,
          original,
          latest,
          ["demo"],
          descriptor,
        );
        const current =
          laterChange === "install record"
            ? { ...latest.record, version: "independent" }
            : latest.record;
        if (laterChange === "install record") {
          await seedInstalledPluginIndex({ "package-owner": current }, { config, env: state.env });
        } else {
          await publish(["demo"], () => ({ ...descriptor(latest), generation: "independent" }));
        }
        await settleUpdatePluginCohort({ runId, env: state.env, fence, action: "rollback" });
        expect(
          await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
        ).toEqual({ "package-owner": current });
        expect(recoveryStore.loadPluginCohortRecovery(runId, { env: state.env })).toBeUndefined();
        expect(
          updateRunWarningMessages(getUpdateRun(runId, { env: state.env })?.steps ?? []),
        ).toEqual([
          expect.stringContaining(
            laterChange === "install record"
              ? "plugin package-owner install record"
              : "plugin demo source snapshot",
          ),
        ]);
      },
    );
  },
);

it("keeps every plugin snapshot of an installation when one of them changed later", async () => {
  await withOpenClawTestState(
    { label: "cohort-owner-pack", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      await state.writeConfig(config);
      const plugins = ["pack/a", "pack/b"];
      const { digests, descriptor } = syntheticSnapshots(state, "package-owner");
      const pack = (version: string) => {
        const installed = generation(state, version, "pack");
        const manifest = path.join(installed.packageDir, "package.json");
        const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
        pkg.openclaw.extensions = ["./dist/a.js", "./dist/b.js"];
        fs.writeFileSync(manifest, JSON.stringify(pkg));
        for (const entry of ["a", "b"]) {
          fs.writeFileSync(path.join(installed.packageDir, "dist", `${entry}.js`), "export {};\n");
        }
        installed.record.sourceSnapshotDigests = Object.fromEntries(
          plugins.map((pluginId) => [pluginId, digests]),
        );
        return {
          ...installed,
          identity: readPluginCohortPublishedArtifactIdentity(installed.packageDir),
        };
      };
      const original = pack("1.0.0");
      const latest = pack("2.0.0");
      const { runId, publish } = await beginOwnerCohortRecovery(
        state,
        original,
        latest,
        plugins,
        descriptor,
      );
      await publish(["pack/a"], () => descriptor(latest, 1, "independent"));
      await settleUpdatePluginCohort({ runId, env: state.env, fence, action: "rollback" });
      expect(
        await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
      ).toEqual({ "package-owner": latest.record });
      const generations = Object.fromEntries(
        ((await readPersistedInstalledPluginIndex({ env: state.env }))?.plugins ?? []).map(
          (plugin) => [
            plugin.pluginId,
            (plugin.sourceSnapshot as Partial<PluginSourceSnapshotDescriptor> | undefined)
              ?.generation,
          ],
        ),
      );
      expect(generations).toEqual({ "pack/a": "independent", "pack/b": "2.0.0" });
      expect(recoveryStore.loadPluginCohortRecovery(runId, { env: state.env })).toBeUndefined();
      expect(
        updateRunWarningMessages(getUpdateRun(runId, { env: state.env })?.steps ?? []),
      ).toEqual([expect.stringContaining("plugin pack/a source snapshot")]);
    },
  );
});
