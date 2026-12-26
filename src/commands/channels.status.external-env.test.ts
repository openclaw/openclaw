import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  cleanupPluginLoaderFixturesForTest,
  makePluginLoaderTempDir,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePluginMetadata,
} from "../plugins/loader.test-fixtures.js";
import { withEnvAsync } from "../test-utils/env.js";
import { channelsStatusCommand } from "./channels/status.js";
import { createCapturingTestRuntime } from "./test-runtime-config-helpers.js";

const mocks = vi.hoisted(() => ({
  callGateway: vi.fn(),
  requireValidConfigFileSnapshot: vi.fn(),
  resolveCommandConfigWithSecrets: vi.fn(),
}));

// mock-isolation: Force the offline status path without contacting a live Gateway.
vi.mock("../gateway/call.js", () => ({ callGateway: mocks.callGateway }));

vi.mock("./config-validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config-validation.js")>()),
  requireValidConfigFileSnapshot: mocks.requireValidConfigFileSnapshot,
}));

// mock-isolation: Resolve only the synthetic external-plugin config and credentials.
vi.mock("../cli/command-config-resolution.js", () => ({
  resolveCommandConfigWithSecrets: mocks.resolveCommandConfigWithSecrets,
}));

afterEach(resetPluginLoaderTestStateForTest);
afterAll(cleanupPluginLoaderFixturesForTest);

it.each(["path", "workspace"])("reports env-only %s channels without loading", async (source) => {
  mocks.callGateway.mockRejectedValue(new Error("gateway closed"));
  useNoBundledPlugins();
  const workspace = makePluginLoaderTempDir();
  const pluginDir =
    source === "path" ? workspace : path.join(workspace, ".openclaw", "extensions", "external");
  fs.mkdirSync(pluginDir, { recursive: true });
  const fullMarker = path.join(pluginDir, "full-loaded.txt");
  writePluginMetadata({
    dir: pluginDir,
    id: "external-env-channel-plugin",
    channels: ["external-env-channel"],
    packageJson: {
      name: "@example/openclaw-external-env-channel",
      version: "1.0.0",
      openclaw: {
        extensions: ["./index.cjs"],
        channel: {
          id: "external-env-channel",
          label: "External",
          aliases: ["external-alias"],
          configuredState: { env: { anyOf: ["EXTERNAL_ENV_CHANNEL_TOKEN"] } },
        },
      },
    },
  });
  fs.writeFileSync(
    path.join(pluginDir, "index.cjs"),
    `require("node:fs").writeFileSync(${JSON.stringify(fullMarker)}, "loaded", "utf-8");`,
    "utf-8",
  );
  const config: OpenClawConfig = {
    ...(source === "workspace" ? { agents: { defaults: { workspace } } } : {}),
    plugins: {
      ...(source === "path" ? { load: { paths: [pluginDir] } } : {}),
      allow: ["external-env-channel-plugin"],
      entries: { "external-env-channel-plugin": { enabled: true } },
    },
  };
  mocks.requireValidConfigFileSnapshot.mockResolvedValue({ path: "/tmp/openclaw.json", config });
  mocks.resolveCommandConfigWithSecrets.mockResolvedValue({
    resolvedConfig: config,
    effectiveConfig: config,
    diagnostics: [],
  });
  const { runtime, logs } = createCapturingTestRuntime();

  await withEnvAsync({ EXTERNAL_ENV_CHANNEL_TOKEN: "token" }, async () => {
    await channelsStatusCommand({ json: true, probe: false }, runtime);
    expect(JSON.parse(logs.at(-1) ?? "{}").configuredChannels).toEqual(["external-env-channel"]);
    await channelsStatusCommand({ channel: "external-env-channel", json: true }, runtime);
    await channelsStatusCommand({ channel: "external-alias", json: true }, runtime);
  });

  expect(fs.existsSync(fullMarker)).toBe(false);
  expect(JSON.parse(logs.at(-1) ?? "{}")).toMatchObject({
    gatewayReachable: false,
    configOnly: true,
    configuredChannels: ["external-env-channel"],
  });
});
