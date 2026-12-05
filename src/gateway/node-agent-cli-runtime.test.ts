import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { NODE_CLAUDE_THINKING_ENV_KEYS } from "../agents/cli-runner/execute-logging.js";
import { NODE_CLAUDE_THINKING_ENV_CAPABILITY } from "../infra/node-commands.js";
import { decodeClaudeCliNodeRunParams } from "../node-host/invoke-agent-cli-claude-params.js";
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
import { NodeRegistry } from "./node-registry.js";
import { makeClient } from "./node-registry.test-helpers.js";

const gateway = {
  getRuntimeConfig: mocks.getRuntimeConfig,
  nodeRegistry: { get: mocks.get, invoke: mocks.invoke },
} as unknown as GatewayRequestContext;

// Turns run under the Gateway's resolver after the originating request ends, without a direct context.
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

  it("dispatches only after the command policy allows the advertised command", async () => {
    mocks.isNodeCommandAllowed.mockReturnValue({ ok: true });
    mocks.invoke.mockResolvedValue({ ok: true });

    const credentials = {
      env: { CLAUDE_CODE_OAUTH_TOKEN: "selected-node-token" },
      clearEnv: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
    };
    await expect(invoke(credentials)).resolves.toEqual({ ok: true });
    expect(mocks.invoke.mock.calls[0]?.[0]).toMatchObject({
      expectedConnId: "conn-1",
      expectedPairingGeneration: "generation-1",
      params: credentials,
    });
  });

  it.each([false, true])(
    "negotiates native-only auth with node support (%s)",
    async (supported) => {
      mocks.isNodeCommandAllowed.mockReturnValue({ ok: true });
      mocks.get.mockReturnValue({
        ...mocks.get(),
        caps: supported ? ["claude-cli-native-auth-v1"] : [],
      });
      mocks.invoke.mockImplementation(async ({ params }) => {
        if (!supported && Object.hasOwn(params, "nativeAuthOnly")) {
          throw new Error("INVALID_REQUEST: unknown param nativeAuthOnly");
        }
        const decoded = await decodeClaudeCliNodeRunParams(JSON.stringify(params));
        expect(decoded.nativeAuthOnly).toBe(supported ? true : undefined);
        return { ok: true };
      });

      await expect(invoke({ nativeAuthOnly: true })).resolves.toEqual({ ok: true });
    },
  );
  it.each([false, true])(
    "negotiates thinking environment keys with node support (%s)",
    async (supported) => {
      mocks.isNodeCommandAllowed.mockReturnValue({ ok: true });
      mocks.get.mockReturnValue({
        ...mocks.get(),
        caps: supported ? [NODE_CLAUDE_THINKING_ENV_CAPABILITY] : [],
      });
      const thinkingEnv = {
        CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: "1",
        MAX_THINKING_TOKENS: "16384",
      };
      mocks.invoke.mockImplementation(async ({ params }) => {
        const envKeys = Object.keys(params.env ?? {});
        const clearEnv = params.clearEnv ?? [];
        for (const key of NODE_CLAUDE_THINKING_ENV_KEYS) {
          if (!supported && (envKeys.includes(key) || clearEnv.includes(key))) {
            throw new Error(`INVALID_REQUEST: clearEnv key is not allowed: ${key}`);
          }
        }
        const decoded = await decodeClaudeCliNodeRunParams(JSON.stringify(params));
        expect(decoded.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("100000");
        expect(decoded.env?.MAX_THINKING_TOKENS).toBe(supported ? "16384" : undefined);
        expect(decoded.clearEnv?.includes("MAX_THINKING_TOKENS")).toBe(supported);
        expect(decoded.clearEnv?.includes("CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING")).toBe(supported);
        expect(decoded.clearEnv).toContain("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
        return { ok: true };
      });

      await expect(
        invoke({
          env: {
            ...thinkingEnv,
            CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000",
          },
          clearEnv: [
            "CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING",
            "MAX_THINKING_TOKENS",
            "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
          ],
        }),
      ).resolves.toEqual({ ok: true });
    },
  );

  it("rechecks the saved account after node pairing resolves", async () => {
    const pairingEntered = createDeferred();
    const pairing = createDeferred<{ identity: string; generation: string }>();
    const resolveCurrentPairingState = vi.fn(() => {
      pairingEntered.resolve();
      return pairing.promise;
    });
    const registry = new NodeRegistry({ resolveCurrentPairingState });
    const pairingIdentity = { identity: "identity-a", generation: "generation-1" };
    const transport = { send: vi.fn(() => false), sendRaw: vi.fn(() => false) };
    registry.registerTransport(
      makeClient("conn-1", "node-1", [], { commands: ["agent.cli.claude.run.v1"] }),
      { pairingIdentity: "identity-a", pairingGeneration: "generation-1" },
      transport,
    );
    mocks.get.mockImplementation((nodeId: string) => registry.get(nodeId));
    mocks.invoke.mockImplementation((params: Parameters<NodeRegistry["invoke"]>[0]) =>
      registry.invoke(params),
    );
    mocks.isNodeCommandAllowed.mockReturnValue({ ok: true });
    const removed = new Error("saved account removed");
    let accountRemoved = false;
    const prepareCredentialUse = vi.fn(async () => {
      if (accountRemoved) {
        throw removed;
      }
    });
    const invocation = invoke({
      stdin: "private conversation history",
      prepareCredentialUse,
    });
    try {
      await Promise.race([pairingEntered.promise, invocation]);
      expect(resolveCurrentPairingState).toHaveBeenCalledOnce();
      expect(prepareCredentialUse).not.toHaveBeenCalled();
      expect(transport.send).not.toHaveBeenCalled();
      accountRemoved = true;
      pairing.resolve(pairingIdentity);
      await expect(invocation).rejects.toBe(removed);
      expect(prepareCredentialUse).toHaveBeenCalledOnce();
      expect(transport.send).not.toHaveBeenCalled();
      expect(transport.sendRaw).not.toHaveBeenCalled();
    } finally {
      pairing.resolve(pairingIdentity);
      registry.unregister("conn-1");
    }
  });
});
