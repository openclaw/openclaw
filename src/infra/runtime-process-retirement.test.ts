import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { retirePluginRuntimeListenerV1 } from "./runtime-process-retirement.js";

const mocks = vi.hoisted(() => ({
  usage: vi.fn(),
  list: vi.fn(),
  command: vi.fn(),
  birth: vi.fn(),
  groups: vi.fn(),
  identity: vi.fn(),
  classify: vi.fn(),
  signal: vi.fn(),
}));
vi.mock("./ports-inspect.js", () => ({ inspectPortUsage: mocks.usage }));
vi.mock("@openclaw/proc-safe/inspect", () => ({
  listProcesses: mocks.list,
}));
vi.mock("./gateway-lock-process.js", () => ({
  readGatewayLockProcessCmdline: mocks.command,
  readGatewayLockProcessStartTime: mocks.birth,
}));
vi.mock("../process/supervisor/service-child-group-ownership.js", () => ({
  readProcessGroupMembers: mocks.groups,
}));
vi.mock("@openclaw/proc-safe/identity", () => ({ readProcessIdentity: mocks.identity }));
vi.mock("./gateway-process-argv.js", () => ({
  classifyOpenClawEntrypointPath: mocks.classify,
  readProcessPackageIdentity: vi.fn(),
}));
vi.mock("../process/kill-tree.js", () => ({ signalProcessTree: mocks.signal }));
const params = {
  runtime: "browserRelayDaemon" as const,
  port: 18799,
  verifyOwner: vi.fn(async () => true),
  signal: new AbortController().signal,
};
beforeEach(() => {
  mocks.usage.mockResolvedValue({ status: "busy", listeners: [{ pid: 321 }] });
  mocks.list.mockReturnValue([
    { pid: 321, owner: "same", identity: { startTimeMicros: 123, exited: false } },
  ]);
  mocks.groups.mockReturnValue([{ pid: 321, command: { uid: process.getuid?.() ?? 0 } }]);
  mocks.birth.mockReturnValue(123);
  mocks.command.mockReturnValue([
    "node",
    "/opt/openclaw/dist/extensions/browser/relay-daemon-entry.js",
    "--port",
    "18799",
  ]);
  mocks.classify.mockReturnValue({
    kind: "openclaw",
    packageIdentity: {
      root: "/opt/openclaw",
      entrypoint: "/opt/openclaw/dist/extensions/browser/relay-daemon-entry.js",
    },
  });
  mocks.identity.mockReturnValue({ startTimeMicros: 123, exited: false });
  mocks.signal.mockImplementation((_pid, _signal, options) => options.onComplete());
  params.verifyOwner.mockResolvedValue(true);
});
afterEach(() => vi.resetAllMocks());
it("gracefully retires only the authenticated same-user runtime listener", async () => {
  await expect(retirePluginRuntimeListenerV1(params)).resolves.toBe(true);
  expect(params.verifyOwner).toHaveBeenCalledOnce();
  expect(mocks.signal).toHaveBeenCalledWith(
    321,
    "SIGTERM",
    expect.objectContaining({ detached: false }),
  );
});
it.each(["foreign", "reused", "different-listener", "different-entrypoint", "unauthenticated"])(
  "does not signal %s process evidence",
  async (reason) => {
    if (reason === "foreign") {
      mocks.groups.mockReturnValue([{ pid: 321, command: { uid: -1 } }]);
      mocks.list.mockReturnValue([
        { pid: 321, owner: "different", identity: { startTimeMicros: 123, exited: false } },
      ]);
    }
    if (reason === "reused") {
      mocks.birth.mockReturnValueOnce(123).mockReturnValue(124);
      mocks.identity
        .mockReturnValueOnce({ startTimeMicros: 123, exited: false })
        .mockReturnValue({ startTimeMicros: 124, exited: false });
    }
    if (reason === "different-listener") {
      mocks.usage
        .mockResolvedValueOnce({ status: "busy", listeners: [{ pid: 321 }] })
        .mockResolvedValue({ status: "busy", listeners: [{ pid: 322 }] });
    }
    if (reason === "different-entrypoint") {
      mocks.classify.mockReturnValue({
        kind: "openclaw",
        packageIdentity: { root: "/opt/openclaw", entrypoint: "/opt/openclaw/dist/index.js" },
      });
    }
    if (reason === "unauthenticated") {
      params.verifyOwner.mockResolvedValue(false);
    }
    await expect(retirePluginRuntimeListenerV1(params)).resolves.toBe(false);
    expect(mocks.signal).not.toHaveBeenCalled();
  },
);
