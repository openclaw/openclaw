import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { PluginInstanceUnavailableError } from "../plugins/plugin-instance-error.js";
import { createOwnedInstance } from "../plugins/plugin-instance.test-support.js";
import { createPluginManifestRecordFixture } from "../plugins/plugin-metadata.test-support.js";
import { writeArtifact } from "../plugins/public-surface.test-support.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { loadChannelSecretContractApi } from "./channel-contract-api.js";
import { createSimpleChannelSecretContract } from "./channel-secret-basic-runtime.js";
import { prepareSecretsRuntimeSnapshot } from "./runtime.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

it("resolves a local channel's secret on reload and during restart after its instance retires", async ({
  onTestFinished,
}) => {
  const stock = tempDirs.make("bundled-channel-");
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "0");
  vi.stubEnv("OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR", "1");
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", stock);
  const channelId = "test-channel";
  writeArtifact(
    path.join(stock, channelId, "secret-contract-api.js"),
    "exports.secretTargetRegistryEntries = [];",
  );
  const overrideId = "local-channel";
  const { record, registry, instance } = createOwnedInstance(overrideId, "config");
  record.channelIds = [channelId];
  record.rootDir = tempDirs.make("local-channel-");
  record.source = writeArtifact(path.join(record.rootDir, "index.js"));
  const fields = {
    channelKey: channelId,
    label: "Local channel",
    mode: "channel-only",
    channelFields: ["localKey"],
    accountFields: [],
  } as const;
  writeArtifact(path.join(record.rootDir, "package.json"), '{"type":"commonjs"}');
  writeArtifact(
    path.join(record.rootDir, "secret-contract-api.js"),
    `const { createSimpleChannelSecretContract } = require("openclaw/plugin-sdk/channel-secret-basic-runtime");
       module.exports = createSimpleChannelSecretContract(${JSON.stringify(fields)});`,
  );
  onTestFinished(async () => {
    await instance.dispose();
  });
  instance.bindModuleLoader(() => createSimpleChannelSecretContract(fields));
  const bundled = createPluginManifestRecordFixture({
    id: channelId,
    origin: "bundled",
    enabledByDefault: true,
    channels: [channelId],
    rootDir: path.join(stock, channelId),
  });
  const selected = createPluginManifestRecordFixture({
    id: overrideId,
    channelConfigs: { [channelId]: { schema: {}, preferOver: [channelId] } },
    channels: [channelId],
    origin: "config",
    rootDir: record.rootDir,
    source: record.source,
  });
  const prepare = (inspectChannelContracts: boolean) =>
    prepareSecretsRuntimeSnapshot({
      config: {
        plugins: { load: { paths: [selected.rootDir] } },
        channels: {
          [channelId]: { localKey: { source: "env", provider: "default", id: "LOCAL_KEY" } },
        },
      },
      env: { ...process.env, LOCAL_KEY: "resolved" },
      ...(inspectChannelContracts
        ? { inspectChannelContracts: { ambientEnvTriggers: "suppress" } }
        : {}),
      includeAuthStoreRefs: false,
      manifestRegistry: { plugins: [bundled, selected] },
    });
  await withPluginRuntimeRegistryScope(registry, async () => {
    expect((await prepare(false)).config.channels?.[channelId]).toMatchObject({
      localKey: "resolved",
    });
    instance.quiesce();
    expect(() => loadChannelSecretContractApi({ channelId, config: {} })).toThrow(
      PluginInstanceUnavailableError,
    );
    expect((await prepare(true)).config.channels?.[channelId]).toMatchObject({
      localKey: "resolved",
    });
  });
});
