import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ExpectedCliError } from "./expected-cli-error.js";
import { callGatewayFromCliWithTransport } from "./gateway-rpc.js";
import { registerIdCli } from "./id-cli.js";
import { PromptInputClosedError, promptText } from "./prompt.js";

vi.mock(import("./gateway-rpc.js"), async (original) => ({
  ...(await original()),
  callGatewayFromCliWithTransport: vi.fn(),
}));
vi.mock(import("./prompt.js"), async (original) => ({
  ...(await original()),
  promptText: vi.fn(),
}));
vi.mock(import("node:timers/promises"), async (original) => {
  const timers = await original();
  return {
    ...timers,
    setTimeout: (_delay, value, options) => timers.setTimeout(0, value, options),
  };
});

const gateway = vi.mocked(callGatewayFromCliWithTransport);
const host = "studio.example.test";
const preview = {
  impact: {
    hostname: host,
    ownerDevices: 1,
    memberDevices: 2,
    nodes: 0,
    members: 2,
    openInvites: null,
    pendingApprovals: 3,
    scheduledWork: null,
  },
};
const approval = {
  code: "ABC23456",
  approveUrl: "https://id.example.test/approve",
  expiresAtMs: 1_800_000_000_000,
  requestId: "fixture",
};
let output: string;
let originalExitCode: typeof process.exitCode;

beforeEach(() => {
  originalExitCode = process.exitCode;
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  gateway.mockReset();
  vi.mocked(promptText).mockReset();
});
afterEach(() => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
});

async function reset(...args: string[]) {
  const program = new Command();
  registerIdCli(program);
  await program.parseAsync(["id", "reset", ...args], { from: "user" });
  for (const call of gateway.mock.calls) {
    expect(call[0]).toBe("openclawId.reset");
    expect(call[3]?.scopes).toEqual(["operator.admin"]);
  }
  return gateway.mock.calls.map((call) => call[2]);
}

it("requires the exact hostname before starting and follows publication", async () => {
  vi.mocked(promptText).mockResolvedValue(host);
  gateway
    .mockResolvedValueOnce({ state: "idle" })
    .mockResolvedValueOnce(preview)
    .mockResolvedValueOnce(approval)
    .mockResolvedValueOnce({ state: "committing" })
    .mockResolvedValueOnce({ state: "publication_pending" })
    .mockResolvedValueOnce({ state: "published" });
  expect(await reset()).toEqual(
    ["status", "preview", "start", "status", "status", "status"].map((action) => ({ action })),
  );
  expect(promptText).toHaveBeenCalledWith(expect.stringContaining(host));
  for (const value of [
    "Open invites: unknown",
    "Nodes: 0",
    "unknown suspended",
    approval.code,
    approval.approveUrl,
    "another device",
    "publication pending",
    "Set up a device again",
  ]) {
    expect(output).toContain(value);
  }
  expect(process.exitCode).toBe(0);
});

it("does not start when the operator types the wrong hostname", async () => {
  gateway.mockResolvedValueOnce({ state: "idle" }).mockResolvedValueOnce(preview);
  vi.mocked(promptText).mockResolvedValue("yes");
  expect(await reset()).toEqual([{ action: "status" }, { action: "preview" }]);
  expect(process.exitCode).toBe(2);
  vi.mocked(promptText).mockRejectedValue(new PromptInputClosedError());
  gateway.mockResolvedValueOnce({ state: "idle" }).mockResolvedValueOnce(preview);
  const closed = reset();
  await expect(closed).rejects.toBeInstanceOf(ExpectedCliError);
  await expect(closed).rejects.toThrow(/add `--yes` to your original command/u);
});

it("never treats unknown as a hostname", async () => {
  gateway
    .mockResolvedValueOnce({ state: "idle" })
    .mockResolvedValueOnce({ impact: { ...preview.impact, hostname: null } });
  await expect(reset()).rejects.toThrow("hostname is unknown");
  expect(promptText).not.toHaveBeenCalled();
});

it.each([
  ["expired", 2],
  ["cancelled", 2],
  ["failed", 1],
] as const)("--yes still requires owner approval and reports %s", async (state, code) => {
  gateway
    .mockResolvedValueOnce({ state: "idle" })
    .mockResolvedValueOnce(preview)
    .mockResolvedValueOnce(approval)
    .mockResolvedValueOnce({ state });
  await reset("--yes");
  expect(output).toContain(approval.code);
  expect(promptText).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(code);
});

it("resumes an active reset without replacing it", async () => {
  gateway
    .mockResolvedValueOnce({ state: "waiting_keys", ...approval })
    .mockResolvedValueOnce({ state: "published" });
  expect(await reset()).toEqual([{ action: "status" }, { action: "status" }]);
  expect(output).toContain(approval.code);
});

it.each([true, false])(
  "reports a new publication error once even when the state does not change (JSON: %s)",
  async (json) => {
    const blocked = { state: "publication_pending", error: "Discovery is unavailable" };
    gateway
      .mockResolvedValueOnce({ state: "publication_pending" })
      .mockResolvedValueOnce(blocked)
      .mockResolvedValueOnce(blocked)
      .mockResolvedValueOnce({ state: "published" });
    await reset(...(json ? ["--json"] : []));
    expect(output.split(blocked.error)).toHaveLength(2);
    if (json) {
      expect(
        output
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([{ state: "publication_pending" }, blocked, { state: "published" }]);
    }
  },
);

it("checks status only once", async () => {
  gateway.mockResolvedValueOnce({ state: "publication_pending" });
  expect(await reset("--status")).toEqual([{ action: "status" }]);
  expect(output).toContain("Remote access stays closed");
});

it.each([true, false])("reports cancellation only when confirmed: %s", async (cancelled) => {
  gateway.mockResolvedValueOnce({ cancelled });
  expect(await reset("--cancel")).toEqual([{ action: "cancel" }]);
  expect(process.exitCode).toBe(cancelled ? 2 : 1);
});

it("rejects conflicting modes without a write", async () => {
  await expect(reset("--status", "--cancel")).rejects.toThrow("not both");
  expect(gateway).not.toHaveBeenCalled();
});

const malformedResetReplies: Array<[string[], unknown]> = [
  [["--status"], null],
  [["--status"], {}],
  [["--status"], { state: 123 }],
  [["--cancel"], null],
  [["--cancel"], {}],
  [["--cancel"], { cancelled: "yes" }],
  [["--yes"], null],
  [["--yes"], {}],
  [["--yes"], { impact: null }],
  [["--yes"], { impact: "bad" }],
];
it.each(malformedResetReplies)(
  "rejects malformed openclawId.reset reply %j for %j before writing text or JSON",
  async (args, reply) => {
    gateway.mockResolvedValue(reply);
    await expect(reset(...args)).rejects.toThrow("Invalid openclawId.reset response");
    await expect(reset(...args, "--json")).rejects.toThrow("Invalid openclawId.reset response");
    expect(output).toBe("");
  },
);
