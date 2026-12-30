import { beforeEach, expect, it, vi } from "vitest";
import type { GatewayService } from "../../daemon/service.js";
import { StateDatabaseOfflineMaintenanceError } from "../../infra/gateway-state-owner-errors.js";
import { GatewayRestartPreparationError } from "../../infra/restart-intent-error.js";

const mocks = vi.hoisted(() => ({
  now: 0,
  readOwner: vi.fn(),
  write: vi.fn(),
}));
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number) => {
    mocks.now += ms;
  },
}));
vi.mock("../../infra/gateway-owner-lease.js", () => ({ readGatewayOwnerLease: mocks.readOwner }));
vi.mock("../../infra/restart-intent.js", () => ({
  clearGatewayRestartIntentSync: vi.fn(),
  prepareGatewayRestartIntentLegacyProcess: async () => undefined,
  writeGatewayRestartIntentSync: mocks.write,
  writeGatewayServiceRestartIntentSync: mocks.write,
}));

import { createServiceRestartIntent } from "./lifecycle-restart-intent.js";

const live = { state: "live", mode: "supervised", pid: 42 };
const refuse = (reason: "serving-owner" | "intent-recording" | "service-command") => () => {
  throw new GatewayRestartPreparationError(reason);
};
const locked = () => {
  throw new StateDatabaseOfflineMaintenanceError("state.sqlite", "startup maintenance", 42, true);
};
const readRuntime = vi.fn();
const prepare = () =>
  createServiceRestartIntent({
    serviceNoun: "Gateway",
    service: {
      readRuntime,
      readCommand: async () => ({ programArguments: ["openclaw", "gateway"] }),
    } as unknown as GatewayService,
  }).prepare();

beforeEach(() => {
  mocks.now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => mocks.now);
  mocks.readOwner.mockReset().mockReturnValue(live);
  mocks.write.mockReset().mockReturnValue(true);
  readRuntime.mockReset().mockResolvedValue({ status: "running", pid: 42 });
});

it.each(["serving-owner", "intent-recording"] as const)(
  "retries after the starting Gateway has published its owner (%s)",
  async (reason) => {
    mocks.write.mockImplementationOnce(refuse(reason));
    mocks.readOwner.mockReturnValueOnce(undefined).mockImplementationOnce(locked);
    await prepare();
    expect(mocks.write).toHaveBeenCalledTimes(2);
    expect(mocks.now).toBe(1_000);
  },
);

it("tries once more when the owner appears right after the refusal", async () => {
  mocks.write.mockImplementationOnce(refuse("serving-owner"));
  await prepare();
  expect(mocks.write).toHaveBeenCalledTimes(2);
});

it("does not wait when nothing refuses", async () => {
  mocks.readOwner.mockReturnValue(undefined);
  await prepare();
  expect(mocks.now).toBe(0);
});

it.each([
  { name: "another live owner", owner: live, status: "running", waited: 500 },
  { name: "a service that stopped", owner: undefined, status: "stopped", waited: 500 },
  { name: "a service that never gets ready", owner: undefined, status: "running", waited: 60_000 },
])("keeps the refusal for $name", async ({ owner, status, waited }) => {
  mocks.write.mockImplementation(refuse("serving-owner"));
  mocks.readOwner.mockReturnValue(owner);
  readRuntime.mockResolvedValue({ status, pid: 42 });
  await expect(prepare()).rejects.toMatchObject({ reason: "serving-owner" });
  expect(mocks.now).toBe(waited);
});

it("never retries an unverified service command", async () => {
  mocks.write.mockImplementation(refuse("service-command"));
  await expect(prepare()).rejects.toMatchObject({ reason: "service-command" });
  expect(mocks.write).toHaveBeenCalledOnce();
});
