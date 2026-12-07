/** Tests fast-path secret collection for channel contract API credentials. */
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { PluginInstanceUnavailableError } from "../plugins/plugin-instance-error.js";
import { createOwnedInstance } from "../plugins/plugin-instance.test-support.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { writeArtifact } from "../plugins/public-surface.test-support.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { loadChannelSecretContractApi } from "./channel-contract-api.js";
import { createSimpleChannelSecretContract } from "./channel-secret-basic-runtime.js";
import { prepareSecretsRuntimeSnapshot } from "./runtime.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const { loadPluginMetadataSnapshotMock } = vi.hoisted(() => ({
  loadPluginMetadataSnapshotMock: vi.fn((_params: unknown) => ({ plugins: [] })),
}));
vi.mock("../plugins/plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-metadata-snapshot.js")>()),
  loadPluginMetadataSnapshot: (params: unknown) =>
    createPluginMetadataSnapshotFixture(loadPluginMetadataSnapshotMock(params)),
  resolvePluginMetadataSnapshot: (params: unknown) => {
    const snapshot = loadPluginMetadataSnapshotMock(params);
    return createPluginMetadataSnapshotFixture({ plugins: snapshot.plugins });
  },
}));

function inspectionEnv() {
  return {
    VITEST: "true",
    OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
    OPENCLAW_BUNDLED_PLUGINS_DIR: tempDirs.make("channel-secret-contracts-"),
  };
}

describe("channel contract api explicit fast path", () => {
  beforeEach(() => {
    loadPluginMetadataSnapshotMock.mockClear();
  });

  it("uses the live channel contract for reload and the inspection contract during retirement", async ({
    onTestFinished,
  }) => {
    const channelId = "test-channel";
    const env = inspectionEnv();
    writeArtifact(
      path.join(env.OPENCLAW_BUNDLED_PLUGINS_DIR, channelId, "secret-contract-api.js"),
      "exports.secretTargetRegistryEntries = [];",
    );
    const { record, registry, instance } = createOwnedInstance(channelId, "config");
    record.rootDir = tempDirs.make("retiring-channel-");
    record.source = writeArtifact(path.join(record.rootDir, "index.js"));
    writeArtifact(path.join(record.rootDir, "secret-contract-api.js"));
    onTestFinished(async () => {
      await instance.dispose();
    });
    instance.bindModuleLoader(() =>
      createSimpleChannelSecretContract({
        channelKey: channelId,
        label: "Local channel",
        mode: "channel-only",
        channelFields: ["localKey"],
        accountFields: [],
      }),
    );
    const snapshot = await withPluginRuntimeRegistryScope(registry, () =>
      prepareSecretsRuntimeSnapshot({
        config: {
          channels: {
            [channelId]: { localKey: { source: "env", provider: "default", id: "LOCAL_KEY" } },
          },
        },
        env: { ...env, LOCAL_KEY: "resolved" },
        includeAuthStoreRefs: false,
        manifestRegistry: { plugins: [] },
      }),
    );
    expect(snapshot.config.channels?.[channelId]).toMatchObject({ localKey: "resolved" });

    instance.quiesce();
    withPluginRuntimeRegistryScope(registry, () => {
      const request = { channelId, config: {} };
      expect(() => loadChannelSecretContractApi(request)).toThrow(PluginInstanceUnavailableError);
      expect(
        loadChannelSecretContractApi({ ...request, env })?.secretTargetRegistryEntries,
      ).toEqual([]);
    });
    expect(loadPluginMetadataSnapshotMock).not.toHaveBeenCalled();
  });

  it("does not fall back to the broad contract-api artifact when the secret artifact is missing", () => {
    const env = inspectionEnv();
    writeArtifact(
      path.join(env.OPENCLAW_BUNDLED_PLUGINS_DIR, "missing", "contract-api.js"),
      "exports.secretTargetRegistryEntries = [];",
    );
    expect(loadChannelSecretContractApi({ channelId: "missing", config: {}, env })).toBeUndefined();
    expect(loadPluginMetadataSnapshotMock).toHaveBeenCalledTimes(1);
    expect(loadPluginMetadataSnapshotMock.mock.calls[0]?.[0]).toMatchObject({
      config: {},
      workspaceDir: expect.any(String),
      allowWorkspaceScopedCurrent: true,
    });
  });
});
