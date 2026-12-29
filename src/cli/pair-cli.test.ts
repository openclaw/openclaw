import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
import { withEnvAsync } from "../test-utils/env.js";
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

const approved = { ...request, status: "approved" };
const rejected = { ...request, status: "rejected" };

async function run(...args: string[]) {
  const program = new Command().exitOverride();
  registerPairCli(program);
  await program.parseAsync(["pair", ...args], { from: "user" });
}

const { set: setTty, restore } = createCliTtyMock([process.stdin]);
afterEach(restore);

const decisions = () => mocks.call.mock.calls.map(([, params]) => params.decision);
const output = () => mocks.log.mock.calls.map(([line]) => line).join("\n");

describe("openclaw pair", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.call.mockReset().mockResolvedValue(request);
  });

  it("shows who is asking and approves only after the operator agrees", async () => {
    setTty(true);
    mocks.prompt.mockResolvedValue(true);
    mocks.call.mockResolvedValueOnce(request).mockResolvedValueOnce(approved);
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

  const invalid = [null, {}, { ...request, status: undefined }, { ...request, status: "unknown" }];
  const lookups = [
    ...invalid,
    approved,
    rejected,
    ...["deviceId", "requestId", "code"].map((key) => Object.assign({}, request, { [key]: " " })),
    ...["remoteIp", "userAgent", "origin"].map((key) => Object.assign({}, request, { [key]: 1 })),
    ...[-1, 1.5, 2 ** 53].map((createdAtMs) => Object.assign({}, request, { createdAtMs })),
  ];
  const approvals = [...invalid, request, rejected, { ...approved, deviceId: "other" }];
  const declines = [...invalid, request, approved, { ...rejected, deviceId: "other" }];
  const env = { OPENCLAW_PROFILE: undefined, OPENCLAW_CONTAINER_HINT: undefined };
  const unreadable =
    "Couldn’t read the pairing request. Cancel it in the browser, then get a new code.";
  for (const [decision, replies, humanOutput] of [
    [undefined, lookups, unreadable],
    ["approve", approvals, "Couldn’t confirm approval. Check `openclaw devices list`."],
    ["reject", declines, "Couldn’t confirm the decline. Check `openclaw devices list`."],
  ] as const) {
    for (const json of decision === "reject" ? [false] : [false, true]) {
      it.each(replies)(`bad ${decision ?? "lookup"} %# (json=${json})`, async (reply) => {
        setTty(true);
        mocks.prompt.mockResolvedValue(decision === "approve");
        if (decision) {
          mocks.call.mockResolvedValueOnce(request);
        }
        mocks.call.mockResolvedValueOnce(reply);
        const args = json ? ["--yes", "--json"] : [];
        await withEnvAsync(env, async () => {
          const pair = run("ABCD-EFGH", ...args);
          await expect(pair).rejects.toMatchObject({ name: "ExpectedCliError", humanOutput });
        });
        expect(decisions()).toEqual(decision ? [undefined, decision] : [undefined]);
        expect(output()).not.toMatch(/Approved\.|Declined\./u);
        expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
      });
    }
  }

  it("rejects the request when the operator answers no", async () => {
    setTty(true);
    mocks.prompt.mockResolvedValue(false);
    mocks.call.mockResolvedValueOnce(request).mockResolvedValueOnce(rejected);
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
