import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../../gateway/agent-runtime-approval-authority.js";
import type { CallGatewayOptions } from "../../gateway/call.js";
import type {
  GatewayRequestContext,
  GatewayRequestOptions,
} from "../../gateway/server-methods/types.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
  type AgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { createOperationalRunInstanceRef } from "../admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import {
  callGatewayTool,
  readGatewayCallOptions,
  resolveMessageActionAgentRuntimeIdentityToken,
} from "./gateway.js";
import { callInProcessGatewayTool } from "./in-process-gateway.js";

const mocks = vi.hoisted(() => ({
  callGateway: vi.fn<(options: CallGatewayOptions) => Promise<unknown>>(),
  handleGatewayRequest: vi.fn<(options: GatewayRequestOptions) => Promise<void>>(),
  config: {} as Record<string, unknown>,
  deviceIdentity: { deviceId: "device", publicKeyPem: "public", privateKeyPem: "private" },
  missingDevice: false,
  deviceIdentityError: undefined as Error | undefined,
}));
vi.mock("../../config/config.js", () => ({
  getRuntimeConfig: () => mocks.config,
  resolveGatewayPort: () => 18789,
}));
vi.mock("../../gateway/call.js", () => ({ callGateway: mocks.callGateway }));
vi.mock("../../gateway/server-methods.js", () => ({
  handleGatewayRequest: mocks.handleGatewayRequest,
}));
vi.mock("../../infra/device-identity-async.js", () => ({
  loadDeviceIdentityIfPresentAsync: async () => (mocks.missingDevice ? null : mocks.deviceIdentity),
  loadOrCreateDeviceIdentityAsync: async () => {
    if (mocks.deviceIdentityError) {
      throw mocks.deviceIdentityError;
    }
    return mocks.deviceIdentity;
  },
}));

const authorities: AgentRunDelegatedAuthority[] = [];
const caller = { agentId: "ops", sessionKey: "agent:ops:main" };
const source = {
  turnSourceChannel: "telegram",
  turnSourceTo: "chat:123",
  turnSourceAccountId: "work",
  turnSourceThreadId: 42,
};
const nodeParams = { nodeId: "node", command: "device.info", idempotencyKey: "invoke" };
const approvalParams = { id: "approval-id", decision: "allow-once" };
const invokeNode = () => callGatewayTool("node.invoke", {}, nodeParams);
const invokeSystemRun = (
  params: Record<string, unknown>,
  extra?: Parameters<typeof callGatewayTool>[3],
) => callGatewayTool("node.invoke", {}, { ...nodeParams, command: "system.run", params }, extra);
const waitForApproval = () => callGatewayTool("exec.approval.waitDecision", {}, approvalParams);
function capturedGatewayCall() {
  expect(mocks.callGateway).toHaveBeenCalledTimes(1);
  return expectDefined(mocks.callGateway.mock.calls[0]?.[0], "Gateway request");
}
function capturedHostedCall() {
  expect(mocks.callGateway).not.toHaveBeenCalled();
  expect(mocks.handleGatewayRequest).toHaveBeenCalledTimes(1);
  return expectDefined(mocks.handleGatewayRequest.mock.calls[0]?.[0], "hosted Gateway request");
}
function runAsCaller<T>(run: () => Promise<T>, localEmbedded = false, boundConfig = mocks.config) {
  const operationalRunInstance = createOperationalRunInstanceRef("run-gateway-tool-test");
  const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
  authorities.push(authority);
  const context = {
    getRuntimeConfig: () => boundConfig,
    validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
    trackExecution: (work: () => Promise<void>) => work(),
    ...(localEmbedded ? { localEmbedded: true } : {}),
  } as GatewayRequestContext;
  return withGatewayToolCallerIdentity(
    {
      ...caller,
      ...source,
      operationalRunInstance,
      gatewayContextResolver: () => context,
      receiptAuthority: () => {
        if (!validateAgentRunDelegatedAuthority(authority)) {
          throw new Error("agent tool caller authority is no longer active");
        }
      },
    },
    run,
  );
}
function schemaError(dispatched?: boolean) {
  return new GatewayClientRequestError({
    code: "INVALID_REQUEST",
    message: "invalid node.invoke params: at root: unexpected property 'turnSourceChannel'",
    details: dispatched === undefined ? undefined : { nodeCommandDispatched: dispatched },
  });
}

function releaseAuthorities() {
  for (const authority of authorities.splice(0)) {
    releaseAgentRunDelegatedAuthority(authority);
  }
}

describe("gateway tool defaults", () => {
  beforeEach(() => {
    releaseAuthorities();
    mocks.callGateway.mockReset().mockResolvedValue({ ok: true });
    mocks.handleGatewayRequest
      .mockReset()
      .mockImplementation(async ({ respond }) => respond(true, { ok: true }));
    mocks.deviceIdentityError = undefined;
    mocks.missingDevice = false;
    mocks.config = {};
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", undefined);
    vi.stubEnv("OPENCLAW_GATEWAY_URL", undefined);
  });
  afterAll(() => {
    releaseAuthorities();
    vi.unstubAllEnvs();
  });

  const retiredConnectionFields = {
    gatewayUrl: "ws://127.0.0.1:18789",
    gatewayToken: "model-supplied-token",
    timeoutMs: "5000",
  };

  it.each([
    ["computer.status", { probe: false }, "computer-run-steps"],
    ["chat.history", { sessionKey: "agent:main:main" }, "chat-history-queue-observation"],
  ] as const)("advertises the capability for %s", async (method, params, cap) => {
    await callGatewayTool(method, {}, params);
    expect(capturedGatewayCall().caps).toContain(cap);
  });

  it.each([
    [undefined, undefined, 30_000],
    [250, undefined, 250],
    [75_000, undefined, 75_000],
    [75_000, 500, 500],
    [75_000, null, null],
  ] as const)(
    "uses configured %s and explicit %s on the transport",
    async (callTimeoutMs, timeoutMs, expected) => {
      mocks.config = { gateway: { callTimeoutMs } };
      await callInProcessGatewayTool("health", {}, { timeoutMs });
      const call = capturedGatewayCall();
      if (timeoutMs === undefined) {
        expect(call.timeoutMs).toBeUndefined();
        expect(call.defaultRequestTimeoutMs).toBe(expected);
      } else {
        expect(call.timeoutMs).toBe(expected);
      }
    },
  );

  it("uses the bound Gateway's deadline when a hosted tool outlasts the ambient default", async () => {
    mocks.config = { gateway: { callTimeoutMs: 250 } };
    const dispatched = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    mocks.handleGatewayRequest.mockImplementationOnce(async ({ respond }) => {
      dispatched.resolve();
      await release.promise;
      respond(true, { ok: true });
    });
    vi.useFakeTimers();
    try {
      const reply = runAsCaller(() => callGatewayTool("health", {}), false, {
        gateway: { callTimeoutMs: 75_000 },
      }).catch((error: unknown) => error);
      await Promise.race([dispatched.promise, reply]);
      await vi.advanceTimersByTimeAsync(1_000);
      release.resolve();
      expect(await reply).toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores per-call Gateway URL and token arguments", async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "fallback-token");
    mocks.config = {
      gateway: { mode: "remote", remote: { url: "wss://gateway.example", token: "remote-token" } },
    };
    await callGatewayTool("health", readGatewayCallOptions(retiredConnectionFields), {});
    const call = capturedGatewayCall();
    expect(call).toMatchObject({ method: "health", timeoutMs: 5000, scopes: ["operator.read"] });
    expect(call.url).toBeUndefined();
    expect(call.token).toBeUndefined();
  });

  it("keeps hosted runs in process when arguments name a Gateway URL", async () => {
    await runAsCaller(() =>
      callGatewayTool("node.list", readGatewayCallOptions(retiredConnectionFields), {}),
    );
    expect(capturedHostedCall().req).toMatchObject({ method: "node.list" });
  });

  it("replays approvals with the persisted device", async () => {
    mocks.deviceIdentityError = new Error("must not create identity during replay");
    await invokeSystemRun(
      { approvalDecision: "allow-once", runId: "approval-async" },
      {
        scopes: ["operator.write", "operator.approvals"],
      },
    );
    const call = capturedGatewayCall();
    expect(call.deviceIdentity).toEqual(mocks.deviceIdentity);
    expect(call.scopes).toEqual(["operator.write", "operator.approvals"]);
    expect(call).not.toHaveProperty("approvalRuntimeToken");
  });

  it("keeps unapproved node runs device-less", async () => {
    await invokeSystemRun({ approved: false });
    const call = capturedGatewayCall();
    expect(call).not.toHaveProperty("deviceIdentity");
    expect(call).not.toHaveProperty("approvalRuntimeToken");
  });

  it.each(["system.run.prepare"])(
    "requires Gateway context support before dispatching %s",
    async (command) => {
      await callGatewayTool(
        "node.invoke",
        {},
        {
          ...nodeParams,
          command,
          params: { executionContext: { subagent: true } },
        },
      );
      expect(capturedGatewayCall().requiredCapabilities).toEqual([
        "system.run.execution-context.v1",
      ]);
    },
  );

  it("fails approval replay closed without a persisted device", async () => {
    mocks.missingDevice = true;
    await expect(
      invokeSystemRun(
        { approved: true, runId: "approval-id" },
        {
          scopes: ["operator.write", "operator.approvals"],
        },
      ),
    ).rejects.toThrow("approved node gateway calls require a stable device identity");
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it("omits message action authority for untrusted destinations", async () => {
    await runAsCaller(async () => {
      expect(
        await resolveMessageActionAgentRuntimeIdentityToken({
          turnCapability: "unused",
          runId: "run-1",
          sessionId: "session-1",
          target: "remote",
        }),
      ).toBeUndefined();
    });
  });

  it.each(["invalid connect params: at /auth: unexpected property 'agentRuntimeIdentityToken'"])(
    "fails stale Gateway identity authentication closed: %s",
    async (message) => {
      mocks.callGateway.mockRejectedValueOnce(new Error(message));
      await expect(
        runAsCaller(() => callGatewayTool("cron.remove", {}, { id: "job-1" }), true),
      ).rejects.toThrow(
        "The running Gateway is from an older OpenClaw build and rejected current agent runtime connection metadata. Restart the Gateway with `openclaw gateway restart`, then retry.",
      );
      expect(capturedGatewayCall().agentRuntimeIdentityToken).toEqual(expect.any(String));
    },
  );

  it("pins hosted cron calls to their local Gateway", async () => {
    mocks.config = {
      gateway: {
        mode: "remote",
        auth: { mode: "token", token: "local-token" },
        remote: { url: "wss://gateway.example", token: "remote-token" },
      },
    };
    vi.stubEnv("OPENCLAW_GATEWAY_URL", "wss://env.example");
    mocks.handleGatewayRequest.mockImplementationOnce(async ({ respond }) =>
      respond(true, { removed: true }),
    );
    await expect(
      runAsCaller(() => callGatewayTool("cron.remove", {}, { id: "job-1" })),
    ).resolves.toEqual({ removed: true });
    const call = capturedHostedCall();
    expect(call.req).toMatchObject({ method: "cron.remove", params: { id: "job-1" } });
    expect(call.context.getRuntimeConfig()).toBe(mocks.config);
    expect(call.client?.connect.scopes).toEqual(["operator.admin"]);
    expect(call.client?.internal?.agentRuntimeIdentity).toMatchObject(caller);
    expect(process.env.OPENCLAW_GATEWAY_TOKEN).toBeUndefined();
  });

  it("overrides forged node provenance", async () => {
    const params = { ...nodeParams, command: "file.fetch", params: { path: "/tmp/a" } };
    await runAsCaller(() =>
      callGatewayTool(
        "node.invoke",
        {},
        {
          ...params,
          turnSourceChannel: "attacker-channel",
          turnSourceTo: "attacker-target",
          turnSourceAccountId: "attacker-account",
          turnSourceThreadId: "attacker-thread",
        },
      ),
    );
    const call = capturedHostedCall();
    expect(call.req.params).toEqual({ ...params, ...source });
    expect(call.client?.internal?.agentRuntimeIdentity).toMatchObject(caller);
  });

  it("retries stale node identity without provenance", async () => {
    mocks.callGateway.mockRejectedValueOnce(
      new Error(
        "invalid connect params: at /auth: unexpected property 'agentRuntimeIdentityToken'",
      ),
    );
    await runAsCaller(invokeNode, true);
    expect(mocks.callGateway).toHaveBeenCalledTimes(2);
    expect(mocks.callGateway.mock.calls[0]?.[0].agentRuntimeIdentityToken).toEqual(
      expect.any(String),
    );
    expect(mocks.callGateway.mock.calls[1]?.[0].agentRuntimeIdentityToken).toBeUndefined();
    expect(mocks.callGateway.mock.calls[1]?.[0].params).toEqual(nodeParams);
  });

  it("retains identity on a node schema retry", async () => {
    mocks.callGateway.mockRejectedValueOnce(schemaError(false));
    await runAsCaller(invokeNode, true);
    expect(mocks.callGateway).toHaveBeenCalledTimes(2);
    expect(mocks.callGateway.mock.calls[1]?.[0].params).toEqual(nodeParams);
    expect(mocks.callGateway.mock.calls[1]?.[0].agentRuntimeIdentityToken).toEqual(
      expect.any(String),
    );
  });

  it.each(["preparation", "retry"])("checks dispatch authority after %s", async (stage) => {
    let current = true;
    const refused = new Error("source closed");
    const sent: unknown[] = [];
    const assertCurrent = vi.fn(() => {
      if (!current) {
        throw refused;
      }
    });
    mocks.callGateway.mockImplementation(async (options) => {
      options.assertDispatchCurrent?.();
      sent.push(options.params);
      current = false;
      throw schemaError(false);
    });
    const result = callGatewayTool("node.invoke", {}, nodeParams, {
      dispatchAuthority: { version: 2, kind: "source-bound", assertCurrent },
    });
    if (stage === "preparation") {
      current = false;
    }
    await expect(result).rejects.toBe(refused);
    expect(assertCurrent).toHaveBeenCalledTimes(stage === "preparation" ? 1 : 2);
    expect(sent).toEqual(stage === "preparation" ? [] : [nodeParams]);
  });

  it.each([true])("requires pre-dispatch proof for node retries: %s", async (dispatched) => {
    const error = schemaError(dispatched);
    mocks.callGateway.mockRejectedValueOnce(error);
    await expect(runAsCaller(invokeNode, true)).rejects.toBe(error);
    expect(mocks.callGateway).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "attaches resolution identity only when required: %s",
    async (required) => {
      await runAsCaller(() =>
        callGatewayTool("exec.approval.resolve", {}, approvalParams, {
          requireAgentRuntimeIdentity: required,
        }),
      );
      const call = capturedHostedCall();
      expect(call.client?.connect.scopes).toEqual(["operator.approvals"]);
      if (required) {
        expect(call.client?.internal?.agentRuntimeIdentity).toMatchObject(caller);
      } else {
        expect(call.client?.internal).not.toHaveProperty("agentRuntimeIdentity");
      }
    },
  );

  it("uses unpaired local approval authority", async () => {
    mocks.config = { gateway: { mode: "remote" } };
    mocks.deviceIdentityError = new Error("state directory read-only");
    await waitForApproval();
    const call = capturedGatewayCall();
    expect(call.approvalRuntimeToken).toEqual(expect.any(String));
    expect(call.scopes).toEqual(["operator.approvals"]);
    expect(call).not.toHaveProperty("deviceIdentity");
  });

  it("binds remote approvals to the requester", async () => {
    mocks.config = {
      gateway: { mode: "remote", remote: { url: "wss://gateway.example", token: "remote-token" } },
    };
    await waitForApproval();
    const call = capturedGatewayCall();
    expect(call.url).toBeUndefined();
    expect(call.token).toBeUndefined();
    expect(call).not.toHaveProperty("approvalRuntimeToken");
    expect(call.deviceIdentity).toEqual(mocks.deviceIdentity);
  });

  it("fails remote approvals without a device", async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_URL", "ws://127.0.0.1:18789");
    mocks.deviceIdentityError = new Error("state directory read-only");
    await expect(waitForApproval()).rejects.toThrow(
      "remote approval gateway calls require a stable device identity",
    );
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });
});
