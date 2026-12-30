import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMatrixMonitorIndexTestHarness } from "./index.test-helpers.js";

const harness = getMatrixMonitorIndexTestHarness();
import { matrixPlugin } from "../../channel.js";
import { resolveMatrixTargets } from "../../resolve-targets.js";
import type { CoreConfig } from "../../types.js";
import { monitorMatrixProvider } from "./index.js";

const monitors: Array<{ controller: AbortController; task: Promise<void> }> = [];
const lookup = vi.mocked(resolveMatrixTargets);
const readPolicy = (cfg: CoreConfig, groupId: string, accountId = "default") =>
  matrixPlugin.groups?.resolveToolPolicy?.({ cfg, groupId, accountId });

beforeEach(() => {
  harness.callOrder.length = 0;
  harness.state.leaseAbortController = new AbortController();
  harness.state.monitorRetirement = null;
  harness.state.monitorRetirementPromise = null;
  harness.state.startClientError = null;
  harness.client.removeAllListeners();
  harness.releaseSharedClientInstance.mockReset().mockImplementation(harness.finalReleaseImpl);
  lookup
    .mockReset()
    .mockImplementation(async ({ inputs }) =>
      inputs.map((input) => ({ input, resolved: true, id: "!resolved:example.org" })),
    );
});

afterEach(async () => {
  for (const monitor of monitors) {
    monitor.controller.abort();
  }
  await Promise.allSettled(monitors.splice(0).map((monitor) => monitor.task));
  delete harness.accountConfig.groups;
});

async function startMonitor() {
  const ready = createDeferred<void>();
  harness.runMatrixStartupMaintenance.mockImplementationOnce(async () => ready.resolve());
  const controller = new AbortController();
  const task = monitorMatrixProvider({ abortSignal: controller.signal });
  const monitor = { controller, task };
  monitors.push(monitor);
  await ready.promise;
  return monitor;
}

describe("Matrix monitor group tool policy", () => {
  it("publishes completed alias resolution only for the current account configuration", async () => {
    harness.accountConfig.groups = {
      "#configured:example.org": { tools: { deny: ["exec"] } },
      "*": { tools: { allow: ["exec"] } },
    };
    const cfg = { channels: { matrix: harness.accountConfig } };
    expect(readPolicy(cfg, "!resolved:example.org")).toMatchObject({ allow: ["exec"] });
    const monitor = await startMonitor();
    expect(readPolicy(cfg, "!resolved:example.org")).toEqual({ deny: ["exec"] });
    expect(readPolicy(cfg, "!unrelated:example.org")).toMatchObject({ allow: ["exec"] });
    expect(
      readPolicy({ ...cfg, session: { dmScope: "per-peer" } }, "!resolved:example.org"),
    ).toEqual({ deny: ["exec"] });
    const edited = {
      channels: { matrix: { groups: { "!resolved:example.org": { tools: { deny: ["read"] } } } } },
    };
    expect(readPolicy(edited, "!resolved:example.org")).toEqual({ deny: ["read"] });
    expect(
      readPolicy({ channels: { matrix: {} } }, "!resolved:example.org", "other"),
    ).toBeUndefined();
    monitor.controller.abort();
    await monitor.task;
    expect(readPolicy(cfg, "!resolved:example.org")).toMatchObject({ allow: ["exec"] });
  });

  it("keeps a resolved fieldless exact entry above wildcard policy", async () => {
    harness.accountConfig.groups = {
      "#configured:example.org": {},
      "*": { tools: { deny: ["exec"] } },
    };
    const cfg = { channels: { matrix: harness.accountConfig } };
    await startMonitor();
    expect(readPolicy(cfg, "!resolved:example.org")).toEqual({ deny: [] });
    expect(readPolicy(cfg, "!unrelated:example.org")).toEqual({ deny: ["exec"] });
  });
});
