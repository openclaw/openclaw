import { beforeEach, describe, expect, it, vi } from "vitest";
import { NODE_AGENT_CLI_INPUT_SUBMITTED } from "../infra/node-commands.js";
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

    await expect(invoke()).resolves.toEqual({
      ok: false,
      error: {
        code: "PERMISSION_DENIED",
        message:
          "paired-node Claude CLI agent runs are blocked by node command policy (denyCommands)",
      },
    });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "preserves the allowed request and stdout with submission receipts=%s",
    async (supportsReceipt) => {
      mocks.isNodeCommandAllowed.mockReturnValue({ ok: true });
      const onProgress = vi.fn();
      const onInputSubmitted = vi.fn();
      mocks.invoke.mockImplementation(async ({ onProgress: consume }) => {
        consume('{"type":');
        if (supportsReceipt) {
          consume(NODE_AGENT_CLI_INPUT_SUBMITTED);
        }
        consume('"result"}\n');
        return { ok: true };
      });

      const credentials = {
        env: { CLAUDE_CODE_OAUTH_TOKEN: "selected-node-token" },
        clearEnv: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
      };
      await expect(invoke({ ...credentials, onProgress, onInputSubmitted })).resolves.toEqual({
        ok: true,
      });
      expect(onProgress.mock.calls).toEqual([['{"type":'], ['"result"}\n']]);
      expect(onInputSubmitted).toHaveBeenCalledTimes(supportsReceipt ? 1 : 0);
      expect(Object.keys(mocks.invoke.mock.calls[0]![0].params).toSorted()).toEqual([
        "argv",
        "clearEnv",
        "env",
        "idleTimeoutMs",
        "stdin",
        "timeoutMs",
      ]);
      expect(mocks.invoke.mock.calls[0]?.[0]).toMatchObject({
        expectedConnId: "conn-1",
        expectedPairingGeneration: "generation-1",
        params: credentials,
      });
      expect(mocks.invoke.mock.calls[0]?.[0].params.env).toMatchObject({
        CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
      });
    },
  );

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
