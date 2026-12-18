import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { collectAgentRunRegistryMetrics } from "./agent-run-registry-state.js";
import * as runs from "./agent-run-registry.js";

beforeEach(runs.resetAgentRunRegistryForTest);
afterEach(() => {
  vi.useRealTimers();
  runs.resetAgentRunRegistryForTest();
});

function observe() {
  const collector = collectAgentRunRegistryMetrics();
  onTestFinished(collector.stop);
  return collector;
}

it("conserves installed contexts through merge, replacement, stale clear, duplicate clear and sweep", () => {
  const { read } = observe();
  const old = runs.getAgentRunLifecycleGeneration();
  runs.registerAgentRunContext("a", {});
  runs.registerAgentRunContext("a", { agentId: "merged" });
  runs.claimAgentRunContext("a", {}, { trackOwner: true });
  expect(read()).toMatchObject({ contexts: 1, installs: 1, claims: 1 });
  const current = runs.rotateAgentRunRegistryLifecycleGeneration();
  runs.claimAgentRunContext("a", {});
  runs.clearAgentRunContext("a", old);
  runs.registerAgentRunContext("b", {});
  expect(read()).toMatchObject({ contexts: 2, installs: 3, replacements: 1, claims: 0, clears: 0 });
  runs.clearAgentRunContext("a", current);
  runs.clearAgentRunContext("a", current);
  expect(runs.sweepStaleRunContexts(-1)).toBe(1);
  expect(read()).toEqual({
    contexts: 0,
    installs: 3,
    replacements: 1,
    clears: 1,
    sweeps: 1,
    claims: 0,
    queuedLeases: 0,
    deferred: 0,
    oldestDeferredSeconds: 0,
  });
});

it("counts claims, not owner records, and ages only the first deferred clear until final release", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const { read } = observe();
  const first = runs.claimAgentRunContext("a", {}, { trackOwner: true });
  const second = runs.claimAgentRunContext("a", {}, { trackOwner: true });
  runs.clearAgentRunContext("a");
  vi.advanceTimersByTime(2500);
  runs.clearAgentRunContext("a");
  expect(read()).toMatchObject({ claims: 2, deferred: 1, oldestDeferredSeconds: 2.5, clears: 0 });
  runs.releaseAgentRunContext("a", first);
  runs.releaseAgentRunContext("a", first);
  expect(read()).toMatchObject({ claims: 1, deferred: 1, contexts: 1 });
  runs.releaseAgentRunContext("a", second);
  expect(read()).toMatchObject({
    claims: 0,
    deferred: 0,
    oldestDeferredSeconds: 0,
    contexts: 0,
    clears: 1,
  });
});

it("counts only resident leases and does not transfer old releases to a new context", () => {
  const gen = runs.getAgentRunLifecycleGeneration();
  runs.registerAgentRunContext("a", {});
  const release = runs.retainQueuedAgentRunContext("a", gen);
  const abandon = runs.retainQueuedAgentRunContext("a", gen);
  const { read } = observe();
  expect(read()).toMatchObject({ contexts: 1, installs: 0, queuedLeases: 2 });
  expect(runs.sweepStaleRunContexts(-1)).toBe(0);
  release?.("admitted");
  release?.("abandoned");
  expect(read()?.queuedLeases).toBe(1);
  runs.clearAgentRunContext("a");
  expect(read()).toMatchObject({ contexts: 0, clears: 1, queuedLeases: 0 });
  runs.registerAgentRunContext("a", {});
  const next = runs.retainQueuedAgentRunContext("a", gen);
  abandon?.("abandoned");
  expect(read()?.queuedLeases).toBe(1);
  next?.("admitted");
  expect(read()?.queuedLeases).toBe(0);
});

it("shares an observation epoch until the last subscriber stops and does not count disabled mutations", () => {
  const one = observe();
  runs.registerAgentRunContext("a", {});
  const two = observe();
  one.stop();
  one.stop();
  expect(one.read()).toBeUndefined();
  expect(two.read()?.installs).toBe(1);
  two.stop();
  runs.clearAgentRunContext("a");
  runs.claimAgentRunContext("b", {}, { trackOwner: true });
  runs.clearAgentRunContext("b");
  expect(observe().read()).toMatchObject({ contexts: 1, deferred: 1, installs: 0, clears: 0 });
});
