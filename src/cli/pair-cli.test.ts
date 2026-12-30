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

import { defaultRuntime } from "../runtime.js";
import { registerPairCli } from "./pair-cli.js";
import { createCliTtyMock } from "./test-runtime-capture.js";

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
    return createCliTtyMock([process.stdin]).restore;
  });
  beforeEach(() => setTty(true));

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

  const variants = (key: keyof typeof request, ...values: unknown[]) =>
    values.map((value) => Object.assign({}, request, { [key]: value }));
  const invalid = [null, {}, ...variants("status", undefined, "unknown")];
  for (const flags of [[], ["--yes", "--json"]]) {
    it.each([
      ...invalid,
      ...variants("status", "approved", "rejected"),
      ...variants("code", " ", "ABCD-EFGH", "JKLMNPQR"),
      ...variants("createdAtMs", -1, 1.5, 2 ** 53),
      ...(["deviceId", "requestId"] as const).flatMap((key) => variants(key, " ")),
      ...(["origin", "remoteIp", "userAgent"] as const).flatMap((key) => variants(key, 1)),
    ])(`bad lookup %# ${flags.join(" ")}`, async (reply) => {
      mocks.call.mockResolvedValue(reply);
      await expect(run("ABCD-EFGH", ...flags)).rejects.toThrow("Couldn’t read the pairing request");
      expect(decisions()).toEqual([undefined]);
      expect(mocks.log).not.toHaveBeenCalled();
      expect(mocks.prompt).not.toHaveBeenCalled();
      expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    });
  }
  const url = "ws://127.0.0.1:19876";
  const hint = " (pass `--token` or `--password` if required)";
  for (const [status, ...flags] of [["approved"], ["approved", "--yes", "--json"], ["rejected"]]) {
    const approve = status === "approved";
    const mismatch = (key: keyof typeof request) => ({ ...request, status, [key]: "JKLMNPQR" });
    const bad = [...invalid, request, ...variants("status", approve ? "rejected" : "approved")];
    bad.push(mismatch("code"), mismatch("requestId"), mismatch("deviceId"));
    it.each([
      ...bad.map((reply) => [reply, [], "", ""] as const),
      [{}, ["--url", url], ` --url ${url}`, hint],
      [{}, ["--port", "19876"], ` --url ${url}`, hint],
      [{}, ["--password", "secret"], "", " with the same `--password`"],
      [{}, ["--url", url, "--token", "secret"], ` --url ${url}`, " with the same `--token`"],
      [{}, ["--url", "wss://u:secret@gw/?token=key"], " --url 'wss://***:***@gw/?token=***'", hint],
      [{}, ["--token", "x", "--password", "y"], "", " with the same `--token` and `--password`"],
    ] as const)(`${status} ${flags.join(" ")} %#`, async (reply, args, target, note) => {
      vi.stubEnv("OPENCLAW_PROFILE", "work").stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", "missing-pair.json");
      mocks.prompt.mockResolvedValue(approve);
      mocks.call.mockResolvedValueOnce(request).mockResolvedValue(reply);
      const action = approve ? "approval" : "the decline";
      const command = `openclaw --profile work devices list${target}`;
      const humanOutput = `Couldn’t confirm ${action}. Check \`${command}\`${note}.`;
      await expect(run("work:ABCD-EFGH", ...flags, ...args)).rejects.toMatchObject({ humanOutput });
      expect(decisions()).toEqual([undefined, approve ? "approve" : "reject"]);
      expect(output()).not.toMatch(/Approved\.|Declined\./u);
      expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    });
  }

  it("rejects the request when the operator answers no", async () => {
    setTty(true);
    mocks.prompt.mockResolvedValue(false);
    mocks.call.mockResolvedValueOnce(request).mockResolvedValue({ ...request, status: "rejected" });
    await run("ABCD-EFGH");
    expect(decisions()).toEqual([undefined, "reject"]);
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
