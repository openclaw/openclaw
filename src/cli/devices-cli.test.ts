import { Command } from "commander";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createSuiteTempRootTracker } from "../test-helpers/temp-dir.js";
import "../test-utils/prepare-compiled-subprocesses.js";
import { expectText } from "../test-utils/text-assertions.js";
import { registerDevicesCli } from "./devices-cli.js";
import { ExpectedCliError } from "./expected-cli-error.js";

const mocks = vi.hoisted(() => ({
  runtime: {
    log: vi.fn(),
    error: vi.fn(),
    exit: vi.fn(),
    writeJson: vi.fn(),
    writeStdout: vi.fn(),
  },
  callGateway: vi.fn(),
  formatGatewayTransportErrorJson: vi.fn(),
  listDevicePairing: vi.fn(),
  approveDevicePairing: vi.fn(),
  summarizeDeviceTokens: vi.fn(),
}));
const { runtime, callGateway, listDevicePairing, approveDevicePairing } = mocks;
vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/call.js")>()),
  callGateway: mocks.callGateway,
  formatGatewayTransportErrorJson: mocks.formatGatewayTransportErrorJson,
  buildGatewayConnectionDetails: () => ({
    url: "ws://127.0.0.1:18789",
    urlSource: "local loopback",
    message: "",
  }),
}));
// mock-isolation: Pairing policy is stubbed below; runtime config loading is not part of this unit contract.
vi.mock("../config/config.js", () => ({
  getRuntimeConfig: () => ({}),
  loadConfig: () => ({}),
}));
vi.mock("./progress.js", () => ({
  withProgress: async (_opts: unknown, fn: () => Promise<unknown>) => await fn(),
}));
vi.mock("../infra/device-pairing.js", () => ({ listDevicePairing: mocks.listDevicePairing }));
vi.mock("../infra/device-pairing-approval.js", () => ({
  approveDevicePairing: mocks.approveDevicePairing,
}));
vi.mock("../infra/device-pairing-tokens.js", () => ({
  summarizeDeviceTokens: mocks.summarizeDeviceTokens,
}));
vi.mock("../runtime.js", () => ({
  defaultRuntime: mocks.runtime,
  writeRuntimeJson: (target: { log: (...args: unknown[]) => void }, value: unknown, space = 2) =>
    target.log(JSON.stringify(value, null, space > 0 ? space : undefined)),
}));

const roots = createSuiteTempRootTracker({ prefix: "openclaw-devices-cli-" });
beforeAll(() => roots.setup());
afterAll(() => roots.cleanup());
beforeEach(async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", await roots.make());
  vi.clearAllMocks();
  runtime.exit.mockImplementation(() => {});
  mocks.formatGatewayTransportErrorJson.mockReturnValue(null);
  listDevicePairing.mockResolvedValue({ pending: [], paired: [] });
  approveDevicePairing.mockResolvedValue(undefined);
  mocks.summarizeDeviceTokens.mockReturnValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

async function run(...argv: string[]) {
  const program = new Command().exitOverride();
  registerDevicesCli(program);
  await program.parseAsync(["devices", ...argv], { from: "user" });
}
async function refusal(...argv: string[]): Promise<string> {
  const failure: unknown = await run(...argv).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  if (!(failure instanceof Error)) {
    throw new Error("Expected a devices refusal");
  }
  expect(failure).toBeInstanceOf(ExpectedCliError);
  expect(failure).toMatchObject({
    humanOutput: failure.message,
    machineOutput: failure.message,
  });
  expect(runtime.error).not.toHaveBeenCalled();
  expect(runtime.writeJson).not.toHaveBeenCalled();
  expect(runtime.exit).not.toHaveBeenCalled();
  return failure.message;
}
const output = () => runtime.log.mock.calls.map(([text]) => text).join("\n");
const errors = () => stripAnsi(runtime.error.mock.calls.map(([text]) => text).join("\n"));

function expectCall(index: number, method: string, fields: Record<string, unknown> = {}) {
  expect(callGateway.mock.calls[index]?.[0]).toEqual(
    expect.objectContaining({ method, ...fields }),
  );
}
function pending(overrides: Record<string, unknown> = {}) {
  return {
    requestId: "req-1",
    deviceId: "device-1",
    displayName: "Device One",
    role: "operator",
    scopes: ["operator.admin"],
    ts: 1,
    ...overrides,
  };
}
function paired(overrides: Record<string, unknown> = {}) {
  return {
    deviceId: "device-1",
    displayName: "Device One",
    roles: ["operator"],
    scopes: ["operator.read"],
    ...overrides,
  };
}
function tokenPaired(overrides: Record<string, unknown> = {}) {
  return paired({ tokens: [{ role: "operator", scopes: ["operator.read"] }], ...overrides });
}
function list(requests: unknown[] = [], devices: unknown[] = []) {
  return callGateway.mockResolvedValueOnce({ pending: requests, paired: devices });
}
function deny(message = "gateway closed (1008): pairing required") {
  callGateway.mockRejectedValueOnce(new Error(message));
}
function nodeDevice(operatorLabel = "Kitchen Mac") {
  return paired({
    deviceId: "android-node",
    displayName: "Colin's S25",
    operatorLabel,
    remoteIp: "192.168.0.202",
    role: "node",
    roles: [],
    nodeSurface: { displayName: "Colin's S25", createdAtMs: 1, approvedAtMs: 1 },
    pendingNodeSurface: {
      requestId: "node-req-1",
      revision: "revision-1",
      displayName: "Reported S25",
      remoteIp: "192.168.0.202",
      ts: 2,
    },
  });
}
function replacementPairing(
  params: {
    original?: Record<string, unknown> | null;
    replacement?: Record<string, unknown>;
    paired?: Record<string, unknown>[];
    vanished?: boolean;
  } = {},
) {
  const request = (requestId: string, overrides: Record<string, unknown> = {}) => ({
    requestId,
    deviceId: "device-1",
    publicKey: "pk",
    ...(Object.hasOwn(overrides, "roles") ? {} : { role: "operator" }),
    scopes: requestId === "req-old" ? ["operator.read"] : ["operator.read", "operator.pairing"],
    clientId: "openclaw-macos",
    clientMode: "cli",
    isRepair: true,
    ts: requestId === "req-old" ? 1 : 2,
    ...overrides,
  });
  const replacement = request("req-new", params.replacement);
  const devices = params.paired ?? [];
  deny("scope upgrade pending approval (requestId: req-new)");
  deny("scope upgrade pending approval (requestId: req-new)");
  listDevicePairing
    .mockResolvedValueOnce({
      pending:
        params.original === null
          ? [replacement]
          : [request("req-old", params.original), replacement],
      paired: devices,
    })
    .mockResolvedValueOnce({ pending: params.vanished ? [] : [replacement], paired: devices });
}
const approvedDevice = { deviceId: "device-1", publicKey: "pk", approvedAtMs: 1, createdAtMs: 1 };
const joinUrl = `https://gateway.example/j/${"a".repeat(22)}`;
const joinCommands = {
  command: `npx -y openclaw@2026.9.9 connect ${joinUrl} --service --session-host`,
  serviceCommand: `npx -y openclaw@2026.9.9 connect ${joinUrl} --service`,
  installedCommand: `openclaw connect ${joinUrl} --service --session-host`,
};
const fallbackNotice = "Direct scope access failed; using local fallback.";
const mismatchError = "local fallback pairing state does not contain the gateway request";
const credentials = ["--token", "secret-token", "--password", "secret-password"];
const remoteConnection = [
  "--url",
  "ws://gateway-user:url-secret@gateway.example:18789/openclaw?cluster=qa",
  "--token",
  "secret-token",
];
const connectionReminder = "Reuse the same connection options when rerunning: --url, --token.";
const connectionSecrets = /gateway-user|url-secret|gateway.example|secret-token/;

describe("approval", () => {
  it.each([
    { name: "explicit admin", request: pending(), device: paired(), scopes: ["operator.admin"] },
    {
      name: "inherited operator token",
      request: pending({ scopes: [] }),
      device: tokenPaired(),
      scopes: ["operator.pairing", "operator.read"],
    },
  ])("selects scopes for $name", async ({ request, device, scopes }) => {
    list([request], [device]).mockResolvedValueOnce({ device: { deviceId: "device-1" } });
    await run("approve", "req-1");
    expectCall(0, "device.pair.list", { scopes: ["operator.pairing"] });
    expectCall(1, "device.pair.approve", { params: { requestId: "req-1" }, scopes });
  });

  it("previews the latest upgrade with safe output and a profile-aware approval command", async () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    list(
      [
        pending({ requestId: "req-old", ts: 1 }),
        pending({ requestId: "req-latest", ts: 2, remoteIp: "10.0.0.9\rspoof" }),
      ],
      [paired()],
    );
    await run(
      "approve",
      "req-old",
      "--latest",
      "--url",
      "ws://gateway.example:18789/openclaw?cluster=qa lab",
      "--timeout",
      "3000",
      ...credentials,
    );
    expect(callGateway).toHaveBeenCalledOnce();
    expectText(
      output(),
      [
        "req-latest",
        "Device One",
        "Approved: roles: operator; scopes: operator.read",
        "Requested scopes exceed the current approval",
        "IP:     10.0.0.9spoof",
      ],
      ["\r"],
    );
    expectText(errors(), [
      "openclaw --profile work devices approve req-latest --url 'ws://gateway.example:18789/openclaw?cluster=qa lab' --timeout 3000",
      "Reuse the same --token/--password options when rerunning.",
    ]);
    expect(errors()).not.toMatch(/secret-token|secret-password/);
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });

  it("previews new pairing by device id when no request id or display name is supplied", async () => {
    list([{ requestId: "req-blank", deviceId: "device-9", displayName: "   ", ts: 1 }]);
    await run("approve");
    expect(callGateway).toHaveBeenCalledOnce();
    expectText(output(), ["device-9", "First-time device pairing request"]);
    expect(errors()).toContain("openclaw devices approve req-blank");
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });

  it("returns a JSON preview with container precedence", async () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", "demo");
    const selected = { requestId: "req-json", deviceId: "device-json", ts: 1 };
    list([selected]);
    await run("approve", "--latest", "--json", "--url", "ws://gateway.example:18789");
    expect(callGateway).toHaveBeenCalledOnce();
    expect(runtime.log).not.toHaveBeenCalled();
    expect(runtime.error).not.toHaveBeenCalled();
    expect(runtime.writeJson).toHaveBeenCalledWith({
      selected,
      approvalState: { kind: "new-pairing", requested: { roles: [], scopes: [] }, approved: null },
      approveCommand:
        "openclaw --container demo devices approve req-json --url ws://gateway.example:18789 --json",
      requiresAuthFlags: { token: false, password: false },
    });
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });

  it("refuses implicit approval without pending requests", async () => {
    callGateway.mockResolvedValueOnce({ pending: [], paired: [] });
    await run("approve");
    expect(callGateway).toHaveBeenCalledOnce();
    expect(runtime.error).toHaveBeenCalledWith("No pending device pairing requests to approve");
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });

  it("suggests node reapproval for a device IP without exposing connection credentials", async () => {
    list([], [nodeDevice()])
      .mockRejectedValueOnce(new Error("device pairing approval denied"))
      .mockRejectedValueOnce({ message: "unknown requestId", gatewayCode: "INVALID_REQUEST" });
    const message = await refusal("approve", "192.168.0.202", "--json", ...remoteConnection);
    expectText(message, [
      "No pending device request matches",
      "Node reapproval pending for Kitchen Mac. Run",
      "openclaw nodes approve node-req-1",
      connectionReminder,
    ]);
    expect(message).not.toMatch(/gateway-user|url-secret|gateway.example|secret-token/);
  });

  it("does not treat cosmetic device names as node approval identifiers", async () => {
    list(
      [],
      [{ ...nodeDevice("Shared Phone"), displayName: "Shared Phone" }],
    ).mockRejectedValueOnce({ message: "unknown requestId", gatewayCode: "INVALID_REQUEST" });
    const message = await refusal("approve", "Shared Phone", "--json");
    expect(message).toContain("No pending device request matches Shared Phone");
    expect(message).not.toContain("openclaw nodes approve");
  });

  it("preserves scope-upgrade recovery guidance in a JSON refusal", async () => {
    list().mockRejectedValueOnce(
      new Error("scope upgrade pending approval (requestId: req-remote)"),
    );
    expect(
      await refusal("approve", "req-remote", "--json", "--url", "wss://gateway.example/ws"),
    ).toBe(
      "This device can't approve its own scope upgrade. Approve it from the Control UI or another authorized device.",
    );
    expect(approveDevicePairing).not.toHaveBeenCalled();
  });

  it("sanitizes device-controlled node guidance before throwing", async () => {
    list([], [nodeDevice("Bad\u001b[2J\nName\r")]).mockRejectedValueOnce({
      message: "unknown requestId",
      gatewayCode: "INVALID_REQUEST",
    });
    const message = await refusal("approve", "192.168.0.202", "--json");
    expectText(message, ["Node reapproval pending for BadName. Run"], ["\u001b", "\r"]);
  });
});

describe("mutations", () => {
  it("removes a paired device", async () => {
    callGateway.mockResolvedValueOnce({ deviceId: "device-1" });
    await run("remove", "device-1");
    expectCall(0, "device.pair.remove", { params: { deviceId: "device-1" } });
  });
  it("normalizes rejection ids and forwards integer timeouts", async () => {
    callGateway.mockResolvedValueOnce({ requestId: "req-1", deviceId: "device-1" });
    await run("reject", "  req-1  ", "--timeout", "15000");
    expectCall(0, "device.pair.reject", { params: { requestId: "req-1" }, timeoutMs: 15000 });
  });
  it.each([
    ["remove", "unknown deviceId", "No paired device matches ghost."],
    ["reject", "unknown requestId", "No pending device request matches ghost."],
  ])("explains %s unknown ids instead of the generic failure", async (command, reason, text) => {
    callGateway.mockRejectedValue(
      Object.assign(new Error(reason), { gatewayCode: "INVALID_REQUEST" }),
    );
    await run(command, "ghost");
    expectCall(0, `device.pair.${command}`);
    expectText(errors(), [text, "devices list"]);
    expect(runtime.exit).toHaveBeenCalledWith(1);
    runtime.error.mockClear();
    runtime.exit.mockClear();
    expect(await refusal(command, "ghost", "--json")).toContain(text);
  });
  it("keeps other remove failures on the root handler", async () => {
    callGateway.mockRejectedValueOnce(new Error("gateway closed"));
    await expect(run("remove", "device-1")).rejects.toThrow("gateway closed");
  });
  it("clears every paired device and pending request", async () => {
    list([{ requestId: "req-1" }], [{ deviceId: "device-1" }, { deviceId: "device-2" }])
      .mockResolvedValueOnce({ deviceId: "device-1" })
      .mockResolvedValueOnce({ deviceId: "device-2" })
      .mockResolvedValueOnce({ requestId: "req-1", deviceId: "device-1" });
    await run("clear", "--yes", "--pending");
    expectCall(0, "device.pair.list");
    expectCall(1, "device.pair.remove", { params: { deviceId: "device-1" } });
    expectCall(2, "device.pair.remove", { params: { deviceId: "device-2" } });
    expectCall(3, "device.pair.reject", { params: { requestId: "req-1" } });
  });
  it("clears around OpenClaw ID browsers, which the Access page manages", async () => {
    list(
      [],
      [paired({ deviceId: "ocid-1", managedBy: "openclaw-id" }), paired()],
    ).mockResolvedValueOnce({ deviceId: "device-1" });
    await run("clear", "--yes");
    expect(callGateway).toHaveBeenCalledTimes(2);
    expectCall(1, "device.pair.remove", { params: { deviceId: "device-1" } });
    expect(stripAnsi(output())).toContain("Kept 1 OpenClaw ID browser");
  });
  it.each([
    { name: "omitted", flags: [], scopes: undefined },
    { name: "empty", flags: ["--no-scopes"], scopes: [] },
  ])("preserves $name node rotation scope intent", async ({ flags, scopes }) => {
    callGateway.mockResolvedValueOnce({ ok: true });
    await run("rotate", "--device", "device-1", "--role", "node", ...flags);
    expectCall(0, "device.token.rotate", {
      params: { deviceId: "device-1", role: "node", scopes },
      scopes: ["operator.admin"],
    });
    expect(runtime.writeJson).toHaveBeenCalledWith({ ok: true });
  });
  it("routes blank revoke targets as JSON without the explicit flag", async () => {
    const message = await refusal("revoke", "--device", " ", "--role", "node");
    expect(callGateway).not.toHaveBeenCalled();
    expectText(message, ["--device and --role are required.", "devices list"]);
  });
  it.each<[string[], string]>([
    [["clear"], "Refusing to clear pairing table without --yes"],
    [["remove", ""], "deviceId is required."],
    [["reject", " "], "requestId is required."],
    [["rename", "--device", "", "--name", "Proof"], "--device and --name are required."],
    [["rename", "--device", "device-1", "--name", " "], "--device and --name are required."],
    [["rotate", "--device", "device-1", "--role", ""], "--device and --role are required."],
  ])("routes %s local JSON refusals before RPC", async (args, message) => {
    expect(await refusal(...args, "--json")).toContain(message);
    expect(callGateway).not.toHaveBeenCalled();
  });
  it("renames a device", async () => {
    callGateway.mockResolvedValueOnce({ deviceId: "device-1", label: "Kitchen Mac" });
    await run("rename", "--device", "device-1", "--name", "Kitchen Mac");
    expectCall(0, "device.pair.rename", { params: { deviceId: "device-1", label: "Kitchen Mac" } });
    expect(stripAnsi(output())).toContain("Kitchen Mac");
  });
  it("mints a join URL with admin scope and prints the pasteable command", async () => {
    callGateway.mockResolvedValueOnce({ joinUrl, setupCode: "opaque", ...joinCommands });
    await run("join-code");
    expectCall(0, "device.pair.setupCode", {
      params: { bootstrapProfile: "node", includeQr: false, joinUrl: true },
      scopes: ["operator.admin"],
    });
    expectText(
      runtime.writeStdout.mock.calls.map(([text]) => text).join("\n"),
      [
        joinUrl,
        joinCommands.command,
        "Installs a background node service that can run agent sessions.",
        `Command-only node: ${joinCommands.serviceCommand}`,
        `Already have OpenClaw installed? Run: ${joinCommands.installedCommand}`,
      ],
      ["opaque"],
    );
    expect(runtime.log).not.toHaveBeenCalled();
  });
  it("returns JSON join commands unless Ctrl+C lands while the request is pending", async () => {
    callGateway.mockResolvedValueOnce({ joinUrl, ...joinCommands });
    await run("join-code", "--json");
    for (const rejected of [false, true]) {
      const scope = new AsyncWorkScope();
      callGateway.mockImplementationOnce(async ({ signal }: { signal?: AbortSignal }) => {
        expect(signal).toBe(scope.signal);
        scope.beginClose();
        return rejected ? Promise.reject(new Error("aborted")) : { joinUrl, ...joinCommands };
      });
      await scope.run(() => run("join-code", "--json"));
    }
    expect(runtime.writeJson.mock.calls).toEqual([[{ joinUrl, ...joinCommands }]]);
    expect(runtime.log).not.toHaveBeenCalled();
  });
  it.each([null, undefined, {}, [], { joinUrl: " " }, { joinUrl: 123, ...joinCommands }])(
    "rejects a malformed device.pair.setupCode join URL reply %j",
    async (reply) => {
      const message =
        "Gateway device.pair.setupCode reply did not include a device join URL. Try again, or contact the Gateway admin if the problem persists.";
      for (const argv of [["join-code"], ["join-code", "--json"]]) {
        callGateway.mockResolvedValueOnce(reply);
        await expect(run(...argv)).rejects.toMatchObject({
          message,
          humanOutput: message,
          machineOutput: message,
        });
      }
      expect(runtime.writeJson).not.toHaveBeenCalled();
      expect(runtime.writeStdout).not.toHaveBeenCalled();
    },
  );
  it.each([
    { joinUrl },
    { ...joinCommands, joinUrl, command: " " },
    { ...joinCommands, joinUrl, serviceCommand: undefined },
    { ...joinCommands, joinUrl, installedCommand: 123 },
  ])("rejects a device.pair.setupCode reply without join commands %j", async (reply) => {
    const message =
      "Gateway device.pair.setupCode reply did not include device join commands. Update the Gateway and try again.";
    for (const argv of [["join-code"], ["join-code", "--json"]]) {
      callGateway.mockResolvedValueOnce(reply);
      await expect(run(...argv)).rejects.toMatchObject({
        message,
        humanOutput: message,
        machineOutput: message,
      });
    }
    expect(runtime.writeJson).not.toHaveBeenCalled();
    expect(runtime.writeStdout).not.toHaveBeenCalled();
  });
});

describe("local fallback", () => {
  it("approves a compatible replacement using inherited operator scopes", async () => {
    replacementPairing({
      original: { scopes: [] },
      paired: [tokenPaired({ publicKey: "pk" })],
    });
    approveDevicePairing.mockResolvedValueOnce({ requestId: "req-new", device: approvedDevice });
    await run("approve", "req-old");
    expect(approveDevicePairing).toHaveBeenCalledWith(
      "req-new",
      { callerScopes: ["operator.admin"], isApprovalCurrent: expect.any(Function) },
      process.env.OPENCLAW_STATE_DIR,
    );
    expectText(output(), [
      fallbackNotice,
      "Pending request req-old was replaced by same-device repair req-new; approving latest compatible request.",
      "(req-new)",
    ]);
  });
  it("emits resolved replacement metadata in JSON mode", async () => {
    replacementPairing();
    approveDevicePairing.mockResolvedValueOnce({ requestId: "req-new", device: approvedDevice });
    await run("approve", "req-old", "--json");
    expect(runtime.writeJson).toHaveBeenCalledWith({
      requestId: "req-new",
      resolved: {
        kind: "same-device-replacement",
        requestedRequestId: "req-old",
        approvedRequestId: "req-new",
      },
      device: { ...approvedDevice, tokens: undefined },
    });
    expect(runtime.log).not.toHaveBeenCalled();
  });
  it.each([
    { name: "missing original", original: null },
    {
      name: "lost scope",
      original: { scopes: ["operator.read", "operator.write"] },
      replacement: { scopes: ["operator.pairing"] },
    },
    { name: "broader scopes", replacement: { scopes: ["operator.read", "operator.write"] } },
    { name: "different device", replacement: { deviceId: "device-2" } },
    {
      name: "different key",
      original: { publicKey: "pk-old" },
      replacement: { publicKey: "pk-new" },
    },
    { name: "changed roles", replacement: { roles: ["operator", "different-role"] } },
    {
      name: "conflicting metadata",
      replacement: { clientId: "openclaw-ios", clientMode: "agent" },
    },
  ])("refuses replacement with $name", async ({ original, replacement }) => {
    replacementPairing({ original, replacement });
    await expect(run("approve", "req-old")).rejects.toThrow(
      "local fallback pairing state does not contain the gateway request",
    );
    expect(approveDevicePairing).not.toHaveBeenCalled();
  });
  it("explains recovery when both requests have disappeared", async () => {
    replacementPairing({ vanished: true });
    await run("approve", "req-old");
    expect(errors()).toContain("No pending device request matches req-old");
    expect(errors()).toContain("openclaw devices list");
    expect(errors()).not.toContain("unknown requestId");
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(approveDevicePairing).not.toHaveBeenCalled();
  });
  it("points at the current request when a gateway request is stale", async () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    deny("scope upgrade pending approval (requestId: req-profile)");
    listDevicePairing.mockResolvedValueOnce({
      pending: [{ requestId: "req-default", deviceId: "device-1", publicKey: "pk", ts: 1 }],
      paired: [],
    });
    const failure = await run("list").then(
      () => {
        throw new Error("expected devices list to fail");
      },
      (error: unknown) => String(error),
    );
    expect(failure).toContain("superseded by a newer pending request");
    expect(failure).toContain("openclaw --profile work devices approve req-default");
    expect(failure).not.toMatch(/OPENCLAW_PROFILE|--token/);
    expect(output()).not.toContain(fallbackNotice);
  });
  it("preserves the mismatch error when the gateway request is absent locally", async () => {
    deny("device pairing required (requestId: req-profile)");
    deny("device pairing required (requestId: req-profile)");
    await expect(run("approve", "req-profile")).rejects.toThrow(mismatchError);
    expect(output()).not.toContain(fallbackNotice);
  });
  it("never falls back locally for an explicit URL", async () => {
    deny();
    await expect(run("list", "--json", "--url", "ws://127.0.0.1:18789")).rejects.toThrow(
      "pairing required",
    );
    expect(listDevicePairing).not.toHaveBeenCalled();
  });
});

describe("list output", () => {
  it("renders safe identities, key-mismatch state, and profile-aware node guidance", async () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    const firstId = "a".repeat(64);
    const secondId = "b".repeat(64);
    list(
      [
        pending({
          publicKey: "new-key",
          displayName: "Bad\u001b[2J\nName",
          remoteIp: "10.0.0.9\rspoof",
        }),
      ],
      [
        paired({
          publicKey: "old-key",
          displayName: "Pair\u001b]8;;https://evil.example\u001b\\ed",
          remoteIp: "10.0.0.1\u007f",
        }),
        nodeDevice("   "),
        paired({
          deviceId: firstId,
          operatorLabel: "Kitchen Mac",
          displayName: "MacBook Pro",
          clientId: "openclaw-macos",
        }),
        paired({ deviceId: secondId, displayName: "Kitchen Mac", clientId: "openclaw-ios" }),
        paired({ deviceId: "dev-client", displayName: undefined, clientId: "openclaw-control-ui" }),
        paired({ deviceId: "dev-id-only", displayName: undefined }),
      ],
    );
    await run("list", ...remoteConnection);
    expect(callGateway).toHaveBeenCalledOnce();
    const text = stripAnsi(output());
    expectText(
      text,
      [
        "BadName",
        "spoof",
        "Paired",
        "new pairing",
        "Device ID",
        "Full device IDs",
        "openclaw-control-ui",
        "dev-id-only",
        "Node reapproval pending for Colin's S25. Run",
        "openclaw --profile work nodes approve node-req-1",
        connectionReminder,
      ],
      ["\u001b", "\r", "scope upgrade", "roles: operator; scopes: operator.read"],
    );
    expect(text.split("\n")).toContain(`  ${firstId}  Kitchen Mac`);
    expect(text.split("\n")).toContain(`  ${secondId}  Kitchen Mac`);
    expect(text).not.toMatch(/MacBook Pro|openclaw-macos|openclaw-ios/);
    expect(output()).not.toMatch(connectionSecrets);
  });
  it("marks OpenClaw ID browsers as managed on the Access page", async () => {
    list([], [paired({ deviceId: "ocid-1", displayName: "Remote", managedBy: "openclaw-id" })]);
    await run("list");
    expectText(stripAnsi(output()), ["Remote (OpenClaw ID)", "Manage them on the Access page"], []);
  });
  it("emits transport failures as JSON", async () => {
    const error = new Error("gateway closed (1006)");
    const payload = {
      ok: false,
      error: { type: "gateway_transport_error", kind: "closed", message: error.message },
      gateway: { url: "ws://127.0.0.1:18789", urlSource: "local loopback" },
    };
    callGateway.mockRejectedValueOnce(error);
    mocks.formatGatewayTransportErrorJson.mockReturnValueOnce(payload);
    await run("list", "--json");
    expect(mocks.formatGatewayTransportErrorJson).toHaveBeenCalledWith(error);
    expect(runtime.writeJson).toHaveBeenCalledWith(payload);
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });
});

describe("malformed pairing list replies", () => {
  const message =
    "Gateway device.pair.list reply did not include pending and paired arrays. Try again, or contact the Gateway admin if the problem persists.";
  it.each([
    null,
    undefined,
    {},
    [],
    { pending: [] },
    { paired: [] },
    { pending: {}, paired: [] },
    { pending: [], paired: "stale" },
  ])("rejects malformed device.pair.list reply %j", async (reply) => {
    for (const argv of [
      ["list"],
      ["list", "--json"],
      ["clear", "--yes"],
      ["rotate", "--device", "device-1", "--role", "operator"],
    ]) {
      callGateway.mockReset();
      callGateway.mockResolvedValueOnce(reply);
      expect(await refusal(...argv)).toBe(message);
      expect(callGateway).toHaveBeenCalledOnce();
      expectCall(0, "device.pair.list");
    }
    expect(runtime.writeJson).not.toHaveBeenCalled();
    expect(runtime.exit).not.toHaveBeenCalled();
  });
  it("preserves empty device.pair.list collections", async () => {
    list();
    await run("list", "--json");
    expect(runtime.writeJson).toHaveBeenCalledWith({ pending: [], paired: [] });
  });
});
