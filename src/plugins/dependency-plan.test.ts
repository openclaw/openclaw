import { beforeEach, expect, it, vi } from "vitest";
import type { PluginsListResult } from "../../packages/gateway-protocol/src/schema/plugins.js";
import type { ClawHubPluginDetail } from "../infra/clawhub-plugin-catalog.js";
import { buildPluginDependencyPlan } from "./dependency-plan.js";

const metadata = vi.hoisted(() => vi.fn());
// mock-isolation: Registry metadata is supplied directly; the graph and installed-state validation stay real.
vi.mock("../infra/clawhub-plugin-dependencies.js", () => ({
  fetchClawHubPluginDependencies: metadata,
}));
const runtimeIds = ["pack/storage", "pack/search"];
const remote: ClawHubPluginDetail = {
  packageName: "@example/pack",
  displayName: "Pack",
  family: "code-plugin",
  isOfficial: true,
  categories: [],
  topics: [],
  configFields: [],
  mcpServers: [],
  skills: [],
  versions: [],
  registry: "https://example.test",
  tags: {},
  selectedRelease: { version: "1.0.0" },
  downloadability: { status: "downloadable" },
  metadata: { manifest: "available", readme: "missing", security: "missing" },
};
function inventory(): PluginsListResult {
  return {
    plugins: runtimeIds.map((id) => ({
      id,
      name: id,
      installed: true,
      enabled: true,
      state: "enabled",
      clawhubPackage: remote.packageName,
      version: "1.0.0",
    })),
    diagnostics: [],
    mutationAllowed: true,
  };
}
beforeEach(() => {
  metadata.mockResolvedValue({ id: "pack", ref: remote.packageName, version: "1.0.0", runtimeIds });
});

it("reuses matching installed runtime entries while keeping the package install identity", async () => {
  const plan = await buildPluginDependencyPlan(remote, inventory());
  expect(plan.blockers).toEqual([]);
  expect(plan.root).toEqual({
    id: "pack",
    ref: remote.packageName,
    version: "1.0.0",
    installed: true,
    enabled: true,
    runtimeIds,
    installedPluginId: "pack/storage",
  });
  expect(plan.plugins).toEqual([]);
});

it.each(["disabled", "version", "identity", "duplicate", "missing"] as const)(
  "does not hide an installed runtime problem behind a valid sibling: %s",
  async (problem) => {
    const local = inventory();
    const second = local.plugins[1]!;
    if (problem === "disabled") {
      second.enabled = false;
      second.state = "disabled";
    }
    if (problem === "version") {
      second.version = "2.0.0";
    }
    if (problem === "identity") {
      second.id = "pack/unknown";
    }
    if (problem === "duplicate") {
      local.plugins.push({ ...local.plugins[0]! });
    }
    if (problem === "missing") {
      local.plugins.pop();
    }
    expect((await buildPluginDependencyPlan(remote, local)).blockers.length).toBeGreaterThan(0);
  },
);
