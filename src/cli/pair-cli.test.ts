import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  call: vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(),
  prompt: vi.fn<() => Promise<boolean>>(),
  log: vi.fn<(line: string) => void>(),
}));

vi.mock("./gateway-rpc.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-rpc.js")>()),
  callGatewayFromCliWithTransport: (
    method: string,
    _opts: unknown,
    params: Record<string, unknown>,
  ) => mocks.call(method, params),
}));
vi.mock("./prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./prompt.js")>()),
  promptYesNo: mocks.prompt,
}));
vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: { log: mocks.log, error: vi.fn(), exit: vi.fn(), writeJson: vi.fn() },
}));

import { registerPairCli } from "./pair-cli.js";

const request = {
  status: "pending",
  requestId: "request-1",
  code: "ABCDEFGH",
  deviceId: "0123456789abcdef",
  remoteIp: "203.0.113.7",
  userAgent: "\u001b[32mSafe Browser\u001b[0m",
  origin: "https://gateway.example",
  createdAtMs: Date.now() - 120_000,
  expiresAtMs: Date.now() + 480_000,
};

async function run(...args: string[]) {
  const program = new Command().exitOverride();
  registerPairCli(program);
  await program.parseAsync(["pair", ...args], { from: "user" });
}

function setTty(value: boolean) {
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
}

const decisions = () => mocks.call.mock.calls.map(([, params]) => params.decision);
const output = () => mocks.log.mock.calls.map(([line]) => line).join("\n");

describe("openclaw pair", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.call.mockResolvedValue(request);
  });

  it("shows who is asking and approves only after the operator agrees", async () => {
    setTty(true);
    mocks.prompt.mockResolvedValue(true);
    mocks.call.mockResolvedValueOnce(request).mockResolvedValue({ ...request, status: "approved" });
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    await run("work:abcd-efgh");
    vi.unstubAllEnvs();
    expect(mocks.call).toHaveBeenCalledWith("device.pair.code", { code: "ABCDEFGH" });
    expect(output()).toMatch(/Gateway profile +work/u);
    expect(output()).toMatch(/Address +203\.0\.113\.7/u);
    expect(output()).toMatch(/Page \(reported\) +https:\/\/gateway\.example/u);
    expect(output()).toMatch(/Browser \(reported\) +Safe Browser/u);
    expect(output()).toContain("01234567");
    expect(output()).toContain("2 minutes ago");
    expect(output()).toContain("If someone sent you this code");
    expect(output()).not.toContain("\u001b");
    expect(mocks.call).toHaveBeenCalledWith("device.pair.code", {
      code: "ABCDEFGH",
      requestId: "request-1",
      decision: "approve",
    });
  });

  it("rejects the request when the operator answers no", async () => {
    setTty(true);
    mocks.prompt.mockResolvedValue(false);
    mocks.call.mockResolvedValueOnce(request).mockResolvedValue({ ...request, status: "rejected" });
    await run("ABCD-EFGH");
    expect(decisions()).toEqual([undefined, "reject"]);
  });

  it.each([
    null,
    {},
    { ...request, status: "approved" },
    { ...request, code: "JKLMNPQR" },
    { ...request, requestId: " " },
    { ...request, deviceId: 1 },
    { ...request, createdAtMs: -1 },
    { ...request, origin: 7 },
  ])("refuses an unreadable pending request before prompting or deciding (%j)", async (reply) => {
    setTty(true);
    mocks.call.mockResolvedValue(reply);
    await expect(run("ABCD-EFGH")).rejects.toThrow("Couldn’t read the pairing request");
    expect(decisions()).toEqual([undefined]);
    expect(mocks.log).not.toHaveBeenCalled();
    expect(mocks.prompt).not.toHaveBeenCalled();
  });

  it.each([
    null,
    {},
    { ...request, status: "approved" },
    { ...request, status: "rejected", requestId: "other" },
    { ...request, status: "rejected", deviceId: "other" },
    { ...request, status: "rejected", code: "JKLMNPQR" },
  ])("refuses to report a decline unless the reply confirms this request (%j)", async (reply) => {
    setTty(true);
    mocks.prompt.mockResolvedValue(false);
    mocks.call.mockResolvedValueOnce(request).mockResolvedValue(reply);
    await expect(run("ABCD-EFGH")).rejects.toThrow("Couldn’t confirm the decline");
    expect(output()).not.toContain("Declined.");
    expect(decisions()).toEqual([undefined, "reject"]);
  });

  it.each([
    null,
    {},
    { ...request, status: "rejected" },
    { ...request, status: "approved", requestId: "other" },
    { ...request, status: "approved", deviceId: "other" },
    { ...request, status: "approved", code: "JKLMNPQR" },
  ])("refuses to report approval unless the reply confirms this request (%j)", async (reply) => {
    mocks.call.mockResolvedValueOnce(request).mockResolvedValue(reply);
    await expect(run("ABCD-EFGH", "--yes")).rejects.toThrow("Couldn’t confirm approval");
    expect(output()).not.toContain("Approved.");
    expect(decisions()).toEqual([undefined, "approve"]);
  });

  it("approves nothing from a terminal that cannot answer", async () => {
    setTty(false);
    await expect(run("ABCD-EFGH")).rejects.toThrow("Nothing was approved");
    expect(decisions()).toEqual([undefined]);
  });

  it("refuses text that is not a code before calling the Gateway", async () => {
    await expect(run("not a code")).rejects.toThrow("not a pairing code");
    expect(mocks.call).not.toHaveBeenCalled();
  });
});
