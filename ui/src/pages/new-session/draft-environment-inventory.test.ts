import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { projectDevicePlacements } from "./device-placement.ts";
import { createDraftFixture } from "./draft-submission-flow.test-support.ts";
import { placementDevice } from "./placement.test-support.ts";

it("keeps other devices selectable while a device's update progress reloads the list", async () => {
  const healthy = placementDevice("healthy");
  const updating = (phase: "preparing" | "done") =>
    placementDevice("updating", {
      updateStatus: { requestId: "request-1", phase, targetVersion: "2027.1.1" },
    });
  const list = vi.fn(async (): Promise<unknown> => ({
    environments: [healthy, updating("preparing")],
  }));
  const { gateway } = createDraftFixture({
    methods: ["agents.list", "environments.list"],
    request: async (method) => (method === "environments.list" ? list() : { sessionPlacement: {} }),
  });
  const reasons = () =>
    projectDevicePlacements(
      gateway.environments,
      undefined,
      gateway.deviceCatalogDisabledReason,
    ).map((device) => device.disabledReason);
  try {
    expect(gateway.deviceCatalogDisabledReason).toBeDefined();
    await gateway.retryRequiredPlacement();
    await gateway.refreshCloudProfiles();
    await gateway.inventory.refresh();
    const settled = reasons();
    expect(settled).toHaveLength(2);
    expect(gateway.deviceCatalogDisabledReason).toBeUndefined();

    const reload = createDeferred<unknown>();
    list.mockImplementation(() => reload.promise);
    const reloaded = gateway.inventory.refresh();
    expect(gateway.deviceCatalogDisabledReason).toBeUndefined();
    expect(reasons()).toEqual(settled);
    reload.resolve({ environments: [healthy, updating("done")] });
    await reloaded;
    expect(reasons()).toEqual(settled);

    list.mockRejectedValue(new Error("unavailable"));
    await gateway.inventory.refresh();
    expect(gateway.deviceCatalogDisabledReason).toBeDefined();
  } finally {
    gateway.disconnect();
  }
});

it.each(["client", "runtimeId", "agentId"] as const)(
  "blocks devices until the list is read again for another %s",
  async (changed) => {
    const { DraftEnvironmentInventory } = await import("./draft-environment-inventory.ts");
    const request = vi.fn(async (): Promise<unknown> => ({ environments: [] }));
    let input = {
      client: { request } as never,
      runtimeId: "first",
      agentId: "first",
      isAdmin: true,
      skip: false,
    };
    const inventory = new DraftEnvironmentInventory(() => input, vi.fn());
    await inventory.start();
    expect(inventory.settled).toBe(true);
    input = { ...input, [changed]: changed === "client" ? { request } : "second" };
    const reloaded = inventory.start();
    expect(inventory.settled).toBe(false);
    await reloaded;
    expect(inventory.settled).toBe(true);
    inventory.retire();
  },
);
