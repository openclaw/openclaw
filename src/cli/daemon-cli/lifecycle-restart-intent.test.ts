import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMockGatewayService } from "../../daemon/service.test-helpers.js";
import { GatewayRestartPreparationError } from "../../infra/restart-intent-error.js";

const write = vi.hoisted(() => vi.fn());
const findOwner = vi.hoisted(() => vi.fn());
vi.mock("node:timers/promises", () => ({ setTimeout: async () => undefined }));
vi.mock("../../commands/gateway-startup-timing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/gateway-startup-timing.js")>()),
  resolveGatewayStartupTiming: () => ({ deadlineMs: 45_000 }),
}));
vi.mock("../../infra/restart-intent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/restart-intent.js")>()),
  clearGatewayRestartIntentSync: vi.fn(),
  prepareGatewayRestartIntentLegacyProcess: findOwner,
  writeGatewayRestartIntentSync: write,
  writeGatewayServiceRestartIntentSync: write,
}));

import { createServiceRestartIntent } from "./lifecycle-restart-intent.js";

const refuse = () => {
  throw new GatewayRestartPreparationError("serving-owner");
};
const readRuntime = vi.fn();
const onWait = vi.fn();
const prepare = () =>
  createServiceRestartIntent({
    onWait,
    serviceNoun: "Gateway",
    service: createMockGatewayService({
      readRuntime,
      readCommand: async () => ({ programArguments: ["openclaw", "gateway"] }),
    }),
  }).prepare();

beforeEach(() => {
  write.mockReset().mockReturnValue(true);
  onWait.mockReset();
  findOwner.mockReset();
  readRuntime.mockReset().mockResolvedValue({ status: "running", pid: 42 });
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("shares one deadline between all waits for the service manager", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (now += 10_000));
  write.mockImplementation(refuse);
  let pid = 42;
  readRuntime.mockImplementation(async () => ({
    status: "unknown",
    state: "deactivating",
    pid: pid++,
  }));
  await expect(prepare()).rejects.toMatchObject({ reason: "serving-owner" });
  expect(readRuntime).toHaveBeenCalledTimes(8);
  expect(write).toHaveBeenCalledTimes(4);
});

it.runIf(process.platform === "linux" || process.platform === "darwin")(
  "gives every look for the owner the same deadline and says once that it waits",
  async () => {
    findOwner.mockImplementation(async (opts: { onWait: () => void }) => opts.onWait());
    write.mockImplementation(refuse);
    let pid = 42;
    readRuntime.mockImplementation(async () => ({ status: "running", pid: pid++ }));
    await expect(prepare()).rejects.toMatchObject({ reason: "serving-owner" });
    const deadlines = findOwner.mock.calls.map(([opts]) => opts.deadline);
    expect(deadlines).toEqual(Array(4).fill(expect.any(Number)));
    expect(new Set(deadlines).size).toBe(1);
    expect(onWait).toHaveBeenCalledOnce();
  },
);

it("does not mention waiting when the Gateway is ready", async () => {
  await prepare();
  expect(onWait).not.toHaveBeenCalled();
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
