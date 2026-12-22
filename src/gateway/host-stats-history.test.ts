import { afterEach, expect, it, vi } from "vitest";
import { validateSystemsHistoryParams } from "../../packages/gateway-protocol/src/index.js";
import { HostStatsHistory } from "./host-stats-history.js";

const MINUTE = 60_000;
const stats = (memoryFreeBytes: number) => ({
  cpuCount: 8,
  loadAverage: [1, 2, 3] as [number, number, number],
  memoryTotalBytes: 100,
  memoryFreeBytes,
  cpuModel: "Apple M5 Max",
  networkRxBytes: 10,
  networkTxBytes: 20,
});

afterEach(() => vi.useRealTimers());

it("serves a time window per machine and drops static facts from samples", () => {
  const history = new HostStatsHistory();
  for (let minute = 0; minute <= 120; minute += 1) {
    history.recordNode("mac", stats(minute % 100), minute * MINUTE);
    history.recordGateway(stats(50), minute * MINUTE);
  }
  history.recordNode("mac", stats(1), 120 * MINUTE);

  const result = history.read({}, 120 * MINUTE);
  expect(result.gateway).toHaveLength(61);
  expect(result.nodes).toEqual([{ nodeId: "mac", samples: expect.any(Array) }]);
  expect(result.nodes[0]!.samples.at(-1)).toEqual({
    atMs: 120 * MINUTE,
    loadAverage: [1, 2, 3],
    memoryTotalBytes: 100,
    memoryFreeBytes: 20,
    networkRxBytes: 10,
    networkTxBytes: 20,
  });
  expect(history.read({ sinceMs: 118 * MINUTE }, 120 * MINUTE).gateway.map((s) => s.atMs)).toEqual([
    119 * MINUTE,
    120 * MINUTE,
  ]);
  expect(history.read({ windowMs: 5 * MINUTE }, 120 * MINUTE).gateway).toHaveLength(6);
});

it("expires samples older than six hours and forgets silent machines", () => {
  const history = new HostStatsHistory();
  history.recordNode("old", stats(1), 0);
  history.recordGateway(stats(1), 0);
  history.recordGateway(stats(1), 7 * 60 * MINUTE);

  const result = history.read({ windowMs: 6 * 60 * MINUTE }, 7 * 60 * MINUTE);
  expect(result.gateway.map((sample) => sample.atMs)).toEqual([7 * 60 * MINUTE]);
  expect(result.nodes).toEqual([]);
});

it("samples the Gateway machine until stopped", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10 * MINUTE);
  const history = new HostStatsHistory();
  const sample = vi.fn(async () => stats(5));
  const stop = history.startGatewaySampling(sample);
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  stop();
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(sample).toHaveBeenCalledTimes(3);
  expect(history.read({}, 17 * MINUTE).gateway).toHaveLength(3);
});

it("bounds requested windows", () => {
  expect(validateSystemsHistoryParams({ windowMs: 6 * 60 * MINUTE })).toBe(true);
  expect(validateSystemsHistoryParams({ windowMs: 7 * 60 * MINUTE })).toBe(false);
  expect(validateSystemsHistoryParams({ nodeId: "x" })).toBe(false);
});

it("forgets silent machines on the Gateway sampling tick, without any history read", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(7 * 60 * MINUTE);
  const history = new HostStatsHistory();
  history.recordNode("departed", stats(1), 0);
  history.recordNode("present", stats(1), 7 * 60 * MINUTE);
  const nodes = (history as unknown as { nodes: Map<string, unknown> }).nodes;
  const stop = history.startGatewaySampling(async () => stats(5));
  await vi.advanceTimersByTimeAsync(0);
  stop();
  expect([...nodes.keys()]).toEqual(["present"]);
});
