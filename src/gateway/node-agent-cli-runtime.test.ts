import { beforeEach, describe, expect, it, vi } from "vitest";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  invoke: vi.fn(),
  getRuntimeConfig: vi.fn(() => ({})),
  isNodeCommandAllowed: vi.fn(),
  resolveNodeCommandAllowlist: vi.fn(() => new Set<string>()),
}));

vi.mock("./node-command-policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./node-command-policy.js")>()),
  isNodeCommandAllowed: mocks.isNodeCommandAllowed,
  resolveNodeCommandAllowlist: mocks.resolveNodeCommandAllowlist,
}));

import { invokeNodeClaudeCliRun } from "./node-agent-cli-runtime.js";

const gateway = {
  getRuntimeConfig: mocks.getRuntimeConfig,
  nodeRegistry: { get: mocks.get, invoke: mocks.invoke },
} as unknown as GatewayRequestContext;

function invoke(overrides: Partial<Parameters<typeof invokeNodeClaudeCliRun>[0]> = {}) {
  return withPluginRuntimeGatewayContextResolver(
    () => gateway,
    () =>
      invokeNodeClaudeCliRun({
        nodeId: "node-1",
        argv: ["-p"],
        stdin: "hello",
        timeoutMs: 10_000,
        idleTimeoutMs: 1_000,
        onProgress: () => {},
        ...overrides,
      }),
  );
}

describe("invokeNodeClaudeCliRun", () => {
  beforeEach(() => {
    mocks.get.mockReset();
    mocks.invoke.mockReset();
    mocks.getRuntimeConfig.mockClear();
    mocks.resolveNodeCommandAllowlist.mockClear();
    mocks.isNodeCommandAllowed.mockReset();
    mocks.get.mockReturnValue({
      connId: "conn-1",
      nodeId: "node-1",
      pairingGeneration: "generation-1",
      commands: ["agent.cli.claude.run.v1"],
      caps: [],
    });
  });

  it("fails closed when Gateway node command policy denies the agent run", async () => {
    mocks.isNodeCommandAllowed.mockReturnValue({ ok: false, reason: "denyCommands" });
    const beforeDispatch = vi.fn<() => Promise<void>>();

    await expect(invoke({ beforeDispatch })).resolves.toEqual({
      ok: false,
      error: {
        code: "PERMISSION_DENIED",
        message:
          "paired-node Claude CLI agent runs are blocked by node command policy (denyCommands)",
      },
    });
    expect(beforeDispatch).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("dispatches only after the command policy allows the advertised command", async () => {
    mocks.isNodeCommandAllowed.mockReturnValue({ ok: true });
    const dispatched = vi.fn();
    mocks.invoke.mockImplementation(
      async (params: Parameters<GatewayRequestContext["nodeRegistry"]["invoke"]>[0]) => {
        await params.authorizeDispatch?.();
        params.isDispatchAuthorized?.();
        dispatched();
        return { ok: true };
      },
    );

    const credentials = {
      env: { CLAUDE_CODE_OAUTH_TOKEN: "selected-node-token" },
      clearEnv: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
    };
    const handedOff = vi.fn<() => void>();
    const beforeDispatch = () => Promise.resolve().then(handedOff);
    await expect(invoke({ ...credentials, beforeDispatch })).resolves.toEqual({ ok: true });
    expect(handedOff).toHaveBeenCalledBefore(dispatched);
    expect(mocks.invoke.mock.calls[0]?.[0]).toMatchObject({
      expectedConnId: "conn-1",
      expectedPairingGeneration: "generation-1",
      params: credentials,
    });
    expect(mocks.invoke.mock.calls[0]?.[0].params.env).toMatchObject({
      CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
    });
  });

  it("requires a node upgrade when the old request validator rejects managed input", async () => {
    mocks.isNodeCommandAllowed.mockReturnValue({ ok: true });
    mocks.invoke.mockResolvedValue({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message:
          "INVALID_REQUEST: environment key is not allowed: CLAUDE_CODE_DISABLE_FILE_MENTIONS",
      },
    });
    await expect(invoke({ env: { CLAUDE_CODE_DISABLE_FILE_MENTIONS: "0" } })).resolves.toEqual({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: "Upgrade and restart this node host for managed Claude input.",
      },
    });
    expect(mocks.invoke.mock.calls[0]?.[0].params.env).toEqual({
      CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
    });
  });
});
