import { beforeEach, expect, it, vi } from "vitest";
import type { GatewayService } from "../../daemon/service.js";
import { GatewayRestartPreparationError } from "../../infra/restart-intent-error.js";

const write = vi.hoisted(() => vi.fn());
vi.mock("node:timers/promises", () => ({ setTimeout: async () => undefined }));
vi.mock("../../infra/restart-intent.js", () => ({
  clearGatewayRestartIntentSync: vi.fn(),
  prepareGatewayRestartIntentLegacyProcess: async () => undefined,
  writeGatewayRestartIntentSync: write,
  writeGatewayServiceRestartIntentSync: write,
}));

import { createServiceRestartIntent } from "./lifecycle-restart-intent.js";

const refuse = () => {
  throw new GatewayRestartPreparationError("serving-owner");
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
  write.mockReset().mockReturnValue(true);
  readRuntime.mockReset().mockResolvedValue({ status: "running", pid: 42 });
});

it("prepares again when the Gateway process was replaced meanwhile", async () => {
  write.mockImplementationOnce(refuse);
  readRuntime.mockResolvedValueOnce({ status: "running", pid: 41 });
  await prepare();
  expect(write).toHaveBeenCalledTimes(2);
});

it("keeps the refusal while the same process is running", async () => {
  write.mockImplementation(refuse);
  await expect(prepare()).rejects.toMatchObject({ reason: "serving-owner" });
  expect(write).toHaveBeenCalledOnce();
});

it("stops after repeated replacements", async () => {
  write.mockImplementation(refuse);
  let pid = 42;
  readRuntime.mockImplementation(async () => ({ status: "running", pid: pid++ }));
  await expect(prepare()).rejects.toMatchObject({ reason: "serving-owner" });
  expect(write).toHaveBeenCalledTimes(4);
});

it("waits for the next process while the service manager restarts the Gateway", async () => {
  readRuntime
    .mockResolvedValueOnce({ status: "unknown", state: "deactivating", pid: 41 })
    .mockResolvedValueOnce({ status: "unknown", state: "activating", subState: "auto-restart" });
  await prepare();
  expect(readRuntime).toHaveBeenCalledTimes(3);
  expect(write).toHaveBeenCalledOnce();
});

it("tries again when the database was locked while recording the intent", async () => {
  write.mockImplementationOnce(() => {
    throw new GatewayRestartPreparationError("intent-recording");
  });
  await prepare();
  expect(write).toHaveBeenCalledTimes(2);
});
