import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  cleanupPluginLoaderFixturesForTest,
  makePluginLoaderTempDir,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "../plugins/loader.test-fixtures.js";
import { loadPreparedInboundPluginRegistry } from "./prepared-model-runtime.inbound-registry.js";
import { withAgentPluginRegistry } from "./runtime-plugins.js";

afterEach(resetPluginLoaderTestStateForTest);
afterAll(cleanupPluginLoaderFixturesForTest);
beforeEach(useNoBundledPlugins);

type Probe = { ticks: number; seen: Record<string, number>; evaluations: number };
const probeKey = "__openclawIngressLoadProbe";

function writeProbePlugin(id: string) {
  return writePlugin({
    id,
    body: `const probe = globalThis[${JSON.stringify(probeKey)}];
probe.seen[${JSON.stringify(id)}] = probe.ticks;
probe.evaluations++;
module.exports = { id: ${JSON.stringify(id)}, register() {} };`,
  });
}

function configFor(plugins: ReturnType<typeof writePlugin>[]): OpenClawConfig {
  return {
    plugins: {
      load: { paths: plugins.map((plugin) => plugin.file) },
      allow: plugins.map((plugin) => plugin.id),
      entries: Object.fromEntries(plugins.map((plugin) => [plugin.id, { enabled: true }])),
      slots: { memory: "none" },
    },
  };
}

async function withTicker<T>(run: (probe: Probe) => Promise<T>): Promise<T> {
  const probe: Probe = { ticks: 0, seen: {}, evaluations: 0 };
  Object.assign(globalThis, { [probeKey]: probe });
  let ticking = true;
  const tick = () => {
    if (ticking) {
      probe.ticks++;
      setImmediate(tick);
    }
  };
  setImmediate(tick);
  try {
    return await run(probe);
  } finally {
    ticking = false;
    Reflect.deleteProperty(globalThis, probeKey);
  }
}

const loaders = {
  "an ingress run": (config: OpenClawConfig, workspaceDir: string) =>
    withAgentPluginRegistry({ config, workspaceDir, run: async (registry) => registry }),
  "an automation script": (config: OpenClawConfig, workspaceDir: string) =>
    loadPreparedInboundPluginRegistry({ config, workspaceDir, allowGatewaySubagentBinding: true }),
};

it.each(Object.entries(loaders))(
  "lets the event loop run between plugins while loading a registry for %s",
  async (_caller, load) => {
    const first = writeProbePlugin("ingress-load-first");
    const second = writeProbePlugin("ingress-load-second");
    const seen = await withTicker(async (probe) => {
      const registry = await load(configFor([first, second]), makePluginLoaderTempDir());
      const loaded = registry.plugins.filter(({ status }) => status === "loaded");
      expect(loaded.map(({ id }) => id)).toEqual(expect.arrayContaining([first.id, second.id]));
      return probe.seen;
    });
    expect(seen[second.id]).toBeGreaterThan(seen[first.id]!);
  },
);

it.each(Object.entries(loaders))(
  "shares one registry load between concurrent requests for %s in the same workspace",
  async (_caller, load) => {
    const plugin = writeProbePlugin("ingress-load-shared");
    const config = configFor([plugin]);
    const workspaceDir = makePluginLoaderTempDir();
    const { results, evaluations } = await withTicker(async (probe) => {
      const registries = await Promise.all([
        load(config, workspaceDir),
        load(config, workspaceDir),
      ]);
      const statuses = registries.map(
        ({ plugins }) => plugins.find(({ id }) => id === plugin.id)?.status ?? "missing",
      );
      return { results: statuses, evaluations: probe.evaluations };
    });
    expect(results).toEqual(["loaded", "loaded"]);
    expect(evaluations).toBe(1);
  },
);
