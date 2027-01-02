import fs from "node:fs";
import path from "node:path";
import { assert, expect, it, vi } from "vitest";
import { createUpdateRun } from "../infra/update-run-ledger.js";
import {
  beginPluginCohortRecovery,
  deletePluginCohortRecovery,
} from "../infra/update-run-recovery-store.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolvePluginInstallRoots, withPluginInstallRoots } from "./install-root-context.js";
import { resolveInstalledPluginIndexStateDatabaseOptions } from "./installed-plugin-index-store-path.js";
import { writePersistedInstalledPluginIndex } from "./installed-plugin-index-store-write.js";
import { readPersistedInstalledPluginIndex } from "./installed-plugin-index-store.js";
import { withPluginCache } from "./plugin-cache.js";
import { createFixture } from "./plugin-generation-artifact.admission.test-support.js";
import { captureResources, createSdkHost } from "./plugin-generation-capture.test-support.js";
import { readPluginMetadataStateRow } from "./plugin-metadata-state-worker.js";
import {
  nativeAdmissionStateFor,
  preparePluginNativeAdmissions,
  settlePluginNativeAdmissions,
} from "./plugin-native-admission-state.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import { beginUpdatePluginCohort } from "./update-cohort-recovery.js";
import { fence, recoveryReservation } from "./update-cohort-recovery.test-support.js";

it.each(["pending", "settled", "different prototype"] as const)(
  "attaches the native generation's host with a %s receipt",
  async (kind) => {
    await withOpenClawTestState({ label: "native-publication-attach" }, async (state) => {
      await using resources = captureResources();
      const fixture = createFixture(state.path("installed"), true);
      const host = createSdkHost(state.path("host"), "original");
      await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
      const cache = resources.cache();
      preparePluginNativeAdmissions(fixture.index, cache);
      const artifact = resources.capture(cache, fixture.root);
      const admission = nativeAdmissionStateFor(cache);
      const [key, published] = [...admission.receipts][0]!;
      expect(admission.publications.get(key)?.data.receipt).toBe(published);
      const namespaceId = published.nativeArtifacts[fixture.filename]!.namespace;
      const live = admission.namespaces.get(namespaceId)!;
      expect(published.nativeNamespaces[namespaceId]!.members).not.toBe(live.members);

      if (kind === "settled") {
        await settlePluginNativeAdmissions(cache);
      } else if (kind === "different prototype") {
        live.members = { ...live.members };
        Object.setPrototypeOf(live.members, null);
      }
      const clone = vi.spyOn(globalThis, "structuredClone");
      const receiptClones = () =>
        clone.mock.calls.filter(
          ([value]) => value && typeof value === "object" && "nativeNamespaces" in value,
        );
      try {
        artifact.linkHost(host);
        expect(receiptClones()).toHaveLength(kind === "pending" ? 0 : 1);
        expect(admission.receipts.get(key)).toBe(published);
        expect(fs.readFileSync(artifact.resolve(fixture.filename)).equals(fixture.bytes)).toBe(
          true,
        );
      } finally {
        clone.mockRestore();
      }
      await settlePluginNativeAdmissions(cache);
      expect(admission.publications.has(key)).toBe(false);
    });
  },
);

it("keeps run-scoped capture receipts out of the shared installed index", async () => {
  await withOpenClawTestState({ label: "native-publication-run-scoped" }, async (state) => {
    await using resources = captureResources();
    const fixture = createFixture(state.path("installed"), true);
    await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
    const cache = resources.cache();
    const operatorRoots = resolvePluginInstallRoots();
    expect(operatorRoots.stateDir).toBe(state.stateDir);
    const runStateDir = state.path("run-state");
    // Reproduce agent exec with operator install roots and a separate run directory.
    withPluginInstallRoots(operatorRoots, () =>
      withPluginSourceCaptureStorage({ stateDir: runStateDir, placement: "state" }, () => {
        preparePluginNativeAdmissions(fixture.index, cache);
        resources.capture(cache, fixture.root);
        const admission = nativeAdmissionStateFor(cache);
        expect(admission.receipts.size).toBe(1);
        expect(admission.publications.size).toBe(0);
        const [receipt] = [...admission.receipts.values()];
        assert(receipt);
        const capturedRoots = Object.values(receipt.nativeNamespaces).map(
          (namespace) => namespace.capturedRoot,
        );
        expect(capturedRoots.length).toBeGreaterThan(0);
        for (const capturedRoot of capturedRoots) {
          expect(capturedRoot.startsWith(runStateDir)).toBe(true);
        }
      }),
    );
    await settlePluginNativeAdmissions(cache);
    const row = await readPluginMetadataStateRow(
      "installed-index",
      resolveInstalledPluginIndexStateDatabaseOptions({ stateDir: state.stateDir }),
    );
    expect(row?.value_json.includes(runStateDir)).toBe(false);
  });
});

it.each([
  { when: "no update is running", startedBy: undefined },
  { when: "this version is updating", startedBy: "this version" },
  { when: "an earlier version is updating", startedBy: "an earlier version" },
])("records a copied state's receipt for its own files while $when", async ({ startedBy }) => {
  await withOpenClawTestState({ label: "native-publication-copied-state" }, async (state) => {
    await using resources = captureResources();
    const originalDir = state.path("original");
    const original = createFixture(path.join(originalDir, "npm"), true);
    await writePersistedInstalledPluginIndex(original.index, { stateDir: originalDir });
    await closeOpenClawStateDatabaseAsync();
    fs.cpSync(originalDir, state.stateDir, { recursive: true });
    const ownRoot = path.join(state.stateDir, path.relative(originalDir, original.root));
    const readInstalled = async () => {
      const row = await readPluginMetadataStateRow("installed-index", { env: state.env });
      return JSON.parse(row!.value_json).index.plugins[0];
    };
    let finishUpdate: (() => void) | undefined;
    if (startedBy) {
      const { runId } = createUpdateRun({ trigger: "cli" }, { env: state.env });
      const installation = { root: state.root, nodePath: process.execPath, buildId: null };
      const versions = {
        from: { ...installation, version: "2026.10.9" },
        to: { ...installation, version: "2026.10.10" },
      };
      const reservation = recoveryReservation(state, runId, versions);
      const update =
        startedBy === "this version"
          ? await beginUpdatePluginCohort({
              runId,
              installKey: state.root,
              env: state.env,
              fence,
              ...versions,
            })
          : beginPluginCohortRecovery(
              reservation,
              {
                runId,
                transactionId: reservation.transactionId,
                revision: 0,
                disposition: "pending",
                installKey: state.root,
                priorArtifacts: [],
                artifacts: [],
                publications: [],
                settledPublications: 0,
              },
              fence,
              { env: state.env },
            );
      if (startedBy === "an earlier version") {
        finishUpdate = () => deletePluginCohortRecovery(update, fence, { env: state.env });
      }
    }

    const cache = resources.cache();
    const index = await withPluginCache(cache, () =>
      readPersistedInstalledPluginIndex({ env: state.env }),
    );
    preparePluginNativeAdmissions(index!, cache);
    resources.capture(cache, ownRoot);
    const admission = nativeAdmissionStateFor(cache);
    const [key, receipt] = [...admission.receipts][0]!;
    await settlePluginNativeAdmissions(cache);
    if (finishUpdate) {
      expect(await readInstalled()).toMatchObject({ rootDir: original.root });
      expect(admission.publications.has(key)).toBe(true);
      finishUpdate();
      await settlePluginNativeAdmissions(cache);
    }
    expect(admission.publications.has(key)).toBe(false);
    expect(await readInstalled()).toMatchObject({
      rootDir: ownRoot,
      sourceAdmissions: { [key]: receipt },
    });
  });
});
