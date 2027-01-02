import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExpectedCliError } from "./expected-cli-error.js";
import { describePendingUnlinks, runUnlink } from "./id-cli-unlink.js";
import { PromptInputClosedError, promptYesNo } from "./prompt.js";

const { callGatewayMock } = vi.hoisted(() => ({
  callGatewayMock:
    vi.fn<(method: string, opts: unknown, params?: unknown, extra?: unknown) => Promise<unknown>>(),
}));

vi.mock(import("./gateway-rpc.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  callGatewayFromCli: (method: string, opts: unknown, params?: unknown, extra?: unknown) =>
    callGatewayMock(method, opts, params, extra) as Promise<Record<string, unknown>>,
}));
vi.mock(import("./prompt.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  promptYesNo: vi.fn(),
}));

const preview = {
  claw_id: "c".repeat(32),
  hostname: "studio-k7x2q.claws.example.test",
  people: 2,
  devices: 4,
  ownerDevices: 1,
  memberDevices: 3,
  nodes: 0,
};

let output: string;
let actions: unknown[];
let discovery: string;
let stdinTty: PropertyDescriptor | undefined;

beforeEach(() => {
  output = "";
  actions = [];
  discovery = "pending";
  stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  vi.mocked(promptYesNo).mockReset();
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  callGatewayMock.mockImplementation(async (_method, _opts, raw) => {
    // SAFETY: runUnlink sends only { action, clawId? } to openclawId.authority.
    const params = raw as { action?: string; clawId?: string } | undefined;
    actions.push(params?.action === "unlink" ? `unlink:${String(params.clawId)}` : params?.action);
    return params?.action === "unlink_preview"
      ? preview
      : { ok: true, unlinked: true, hostname: preview.hostname, discovery };
  });
});

afterEach(() => {
  if (stdinTty) {
    Object.defineProperty(process.stdin, "isTTY", stdinTty);
  } else {
    Reflect.deleteProperty(process.stdin, "isTTY");
  }
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

const write = (json: unknown, text: string) => {
  output += `${text}\n`;
};

describe("openclaw id unlink", () => {
  it("directs v2 owners to fresh account confirmation even with --yes", async () => {
    const accountUnlinkUrl = "https://claws.example.test/?unlink=example";
    callGatewayMock.mockResolvedValueOnce({ accountUnlinkUrl });
    await runUnlink({ yes: true }, write);
    expect(callGatewayMock).toHaveBeenCalledTimes(1);
    expect(promptYesNo).not.toHaveBeenCalled();
    expect(output).toContain(accountUnlinkUrl);
    expect(output).not.toContain("Unlinked");
  });

  it("warns with the counts, the address and the retired name", async () => {
    vi.mocked(promptYesNo).mockResolvedValue(false);
    await runUnlink({}, write);
    expect(output).toContain(
      [
        "Unlink studio-k7x2q.claws.example.test from OpenClaw ID?",
        "  - 2 people and 4 devices lose access now (1 owner device, 3 member devices). Members are removed; linking again starts with no one.",
        "  - https://studio-k7x2q.claws.example.test stops working at once.",
        '  - The name "studio" can never be used again, by any account.',
        "  - Conversations and everything else on this computer stay. You can link it again later as a new claw.",
      ].join("\n"),
    );
  });

  it("changes nothing when the owner declines", async () => {
    vi.mocked(promptYesNo).mockResolvedValue(false);
    await runUnlink({}, write);
    expect(actions).toEqual(["unlink_preview"]);
    expect(output).toContain("lose access now");
    expect(output).toContain("Not unlinked. Nothing changed.");
  });

  it("unlinks after confirmation and says when Discovery still needs it", async () => {
    vi.mocked(promptYesNo).mockResolvedValue(true);
    await runUnlink({}, write);
    expect(actions).toEqual(["unlink_preview", `unlink:${"c".repeat(32)}`]);
    expect(output).toContain("Unlinked studio-k7x2q.claws.example.test.");
    expect(output).toContain("OpenClaw ID couldn't be reached");
  });

  it("reports a never-registered claw as unlinked here only, and a waiting unlink in status", async () => {
    discovery = "local_only";
    await runUnlink({ yes: true }, write);
    expect(output).toContain("OpenClaw ID never registered this claw");
    expect(output).not.toMatch(/retired|can't be used again/);
    expect(process.exitCode).toBeUndefined();
    discovery = "pending";
    await runUnlink({ yes: true }, write);
    expect(process.exitCode).toBeUndefined();
    expect(describePendingUnlinks([{ hostname: preview.hostname }])).toEqual([
      `Unlink pending: ${preview.hostname} is unlinked here; OpenClaw ID gets the unlink when it can be reached.`,
    ]);
    discovery = "refused";
    await runUnlink({ yes: true }, write);
    expect(process.exitCode).toBe(2);
  });

  it("skips the question with --yes, and --json needs --yes", async () => {
    await runUnlink({ yes: true }, write);
    expect(promptYesNo).not.toHaveBeenCalled();
    expect(actions).toEqual(["unlink_preview", `unlink:${"c".repeat(32)}`]);
    await expect(runUnlink({ json: true }, write)).rejects.toThrow("--json needs --yes");
  });

  it.each([
    { piped: "an unanswered close", confirm: null },
    { piped: "a piped decline", confirm: false },
    { piped: "a piped confirmation", confirm: true },
  ])("keeps asking over non-terminal stdin, refusing only $piped", async ({ confirm }) => {
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false });
    if (confirm === null) {
      vi.mocked(promptYesNo).mockRejectedValue(new PromptInputClosedError());
    } else {
      vi.mocked(promptYesNo).mockResolvedValue(confirm);
    }
    const error = await runUnlink({}, write).catch((caught: unknown) => caught);
    if (confirm === null) {
      expect(error).toBeInstanceOf(ExpectedCliError);
      expect((error as Error).message).toContain("stdin closed before an answer was received");
      expect((error as Error).message).toContain("add `--yes` to your original command");
      expect((error as Error).message).not.toContain("openclaw id unlink");
    } else {
      expect(error).toBeUndefined();
    }
    expect(promptYesNo).toHaveBeenCalledTimes(1);
    expect(actions).toEqual(
      confirm === true ? ["unlink_preview", `unlink:${"c".repeat(32)}`] : ["unlink_preview"],
    );
    expect(output).toContain("lose access now");
    if (confirm === false) {
      expect(output).toContain("Not unlinked. Nothing changed.");
    }
  });

  const badUnlinkReplies: Array<[string, unknown]> = [
    ["unlink_preview", null],
    ["unlink_preview", {}],
    ["unlink_preview", { claw_id: "c".repeat(32) }],
    ["unlink_preview", { ...preview, claw_id: undefined }],
    ["unlink_preview", { ...preview, claw_id: "invalid" }],
    ["unlink_preview", { ...preview, people: Number.NaN }],
    ["unlink_preview", { accountUnlinkUrl: 42 }],
    ["unlink_preview", { accountUnlinkUrl: "" }],
    ["unlink_preview", { accountUnlinkUrl: "   " }],
    ["unlink_preview", { accountUnlinkUrl: "https://claws.example.test/" }],
    ["unlink_preview", { accountUnlinkUrl: "https://claws.example.test/?unlink=" }],
    ["unlink_preview", { accountUnlinkUrl: "https://claws.example.test/?unlink=%20" }],
    ["unlink_preview", { accountUnlinkUrl: "http://claws.example.test/?unlink=example" }],
    ["unlink", null],
    ["unlink", {}],
    ["unlink", { unlinked: true }],
    ["unlink", { ok: true, unlinked: false, hostname: preview.hostname, discovery: "pending" }],
    ["unlink", { ok: true, unlinked: true, hostname: preview.hostname, discovery: "unknown" }],
    [
      "unlink",
      {
        ok: true,
        unlinked: true,
        hostname: preview.hostname,
        discovery: "pending",
        followUpError: 42,
      },
    ],
  ];
  it.each(badUnlinkReplies)(
    "rejects malformed %s reply %j before writing text or JSON",
    async (action, reply) => {
      callGatewayMock.mockImplementation(async (_method, _opts, raw) => {
        const params = raw as { action?: string };
        actions.push(params.action ?? "unknown");
        if (params.action === action) {
          return reply;
        }
        return params.action === "unlink_preview"
          ? preview
          : { ok: true, unlinked: true, hostname: preview.hostname, discovery: "pending" };
      });
      const jsonWrite = (data: unknown, text: string) => {
        output += `${JSON.stringify(data)}\n${text}\n`;
      };
      const expectedActions =
        action === "unlink_preview" ? ["unlink_preview"] : ["unlink_preview", "unlink"];
      await expect(runUnlink({ yes: true }, write)).rejects.toThrow("Invalid openclawId.authority");
      expect(actions).toEqual(expectedActions);
      expect(output).not.toContain("Unlinked ");
      expect(output).not.toContain("Sign in to OpenClaw ID");
      output = "";
      actions = [];
      await expect(runUnlink({ yes: true, json: true }, jsonWrite)).rejects.toThrow(
        "Invalid openclawId.authority",
      );
      expect(actions).toEqual(expectedActions);
      expect(output).toBe("");
    },
  );
});
