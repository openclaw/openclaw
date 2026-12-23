import { expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGatewayStartupPluginPlanFromRegistry } from "./gateway-startup-plugin-plan.js";
import { createInstalledPluginIndexFixture } from "./gateway-startup.test-helpers.js";
import { createPluginManifestRecordFixture } from "./plugin-metadata.test-support.js";

const store = (expected: string[]) => ["memory-fusion", ...expected];
it.each([
  { owner: false, entry: { memoryBackend: true }, expected: store(["memory-store"]) },
  { owner: false, entry: { memoryBackend: false }, expected: store([]) },
  { owner: false, entry: {}, expected: store([]) },
  { owner: true, entry: {}, expected: store(["memory-store"]) },
  { owner: true, entry: { memoryBackend: false }, expected: store([]) },
])(
  "starts a non-owner memory plugin as a backend only when requested (owner $owner, $entry)",
  ({ owner, entry, expected }) => {
    const manifestRegistry = {
      plugins: [
        createPluginManifestRecordFixture({
          id: "memory-fusion",
          kind: "memory",
          origin: "global",
          ...(owner ? { memoryBackends: true } : {}),
        }),
        createPluginManifestRecordFixture({ id: "memory-store", kind: "memory", origin: "global" }),
      ],
      diagnostics: [],
    };
    const index = createInstalledPluginIndexFixture(manifestRegistry);
    const config: OpenClawConfig = {
      channels: {},
      plugins: {
        slots: { memory: "memory-fusion" },
        entries: {
          "memory-fusion": { enabled: true },
          "memory-store": { enabled: true, ...entry },
        },
      },
    };
    expect(
      resolveGatewayStartupPluginPlanFromRegistry({ config, env: {}, index, manifestRegistry })
        .pluginIds,
    ).toEqual(expected);
  },
);

it.each([
  { policy: {}, imports: true },
  { policy: { allow: ["knowledge", "memory-core"] }, imports: true },
  { policy: { allow: ["knowledge"] }, imports: false },
  { policy: { deny: ["memory-core"] }, imports: false },
  { policy: { entries: { "memory-core": { enabled: false } } }, imports: false },
])("respects workspace import policy with Knowledge selected: $policy", ({ policy, imports }) => {
  const manifestRegistry = {
    plugins: ["knowledge", "memory-core"].map((id) =>
      createPluginManifestRecordFixture({ id, kind: "memory", origin: "bundled" }),
    ),
    diagnostics: [],
  };
  const index = createInstalledPluginIndexFixture(manifestRegistry);
  const config = { plugins: { slots: { memory: "knowledge" }, ...policy } };
  expect(
    resolveGatewayStartupPluginPlanFromRegistry({ config, env: {}, index, manifestRegistry })
      .pluginIds,
  ).toEqual(imports ? ["knowledge", "memory-core"] : ["knowledge"]);
});
