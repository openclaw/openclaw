import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, expect, it, vi } from "vitest";

const prewarm = vi.fn(async () => {});
const loadRuntime = vi.fn();

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  // mock-isolation: Observe worker-runtime evaluation without starting workers.
  vi.doMock("./src/memory/manager-cpu-worker-runtime.js", () => {
    loadRuntime();
    return { prewarmMemorySearchWorker: prewarm };
  });
});

const disabled = { memory: { search: { enabled: false } } };
const enabled = { memory: { search: { enabled: true } } };

it.each<{ name: string; config: OpenClawConfig; calls: number }>([
  { name: "globally disabled search", config: disabled, calls: 0 },
  {
    name: "disabled overrides for every agent",
    config: { ...enabled, agents: { entries: { first: disabled, second: disabled } } },
    calls: 0,
  },
  { name: "an explicitly empty roster", config: { agents: { entries: {} } }, calls: 0 },
  {
    name: "one enabled override despite the global disable",
    config: { ...disabled, agents: { entries: { first: {}, second: enabled } } },
    calls: 1,
  },
  { name: "a normally enabled agent", config: { agents: { entries: { main: {} } } }, calls: 1 },
  { name: "the raw implicit agent", config: {}, calls: 1 },
])("worker loads and prewarms for $name: $calls", async ({ config, calls }) => {
  const { prewarmMemorySearchWorker } = await import("./prewarm-api.js");
  await prewarmMemorySearchWorker(config);
  expect(loadRuntime).toHaveBeenCalledTimes(calls);
  expect(prewarm).toHaveBeenCalledTimes(calls);
});
