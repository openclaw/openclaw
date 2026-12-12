import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { WorkerToolSurfaceSchema } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { validateWorkerAdmissionResponseFrame } from "../../packages/gateway-protocol/src/worker-response-validators.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareCoreToolPolicy } from "./prepared-tool-surface.js";
import { prepareAgentToolSurfacePresentation } from "./tool-surface-plan.js";

const hello = (overrides: Record<string, unknown> = {}) => ({
  type: "worker-hello-ok",
  environmentId: "worker-1",
  sessionId: null,
  ownerEpoch: 1,
  rpcSetVersion: 1,
  protocolFeatures: ["worker-heartbeat-v1"],
  credentialExpiresAtMs: 10_000,
  policy: { heartbeatIntervalMs: 15_000, maxPayload: 1_024 },
  ...overrides,
});
const response = (payload: unknown, id = "admission-1") => ({ type: "res", id, ok: true, payload });

/**
 * A path-scoped model makes the worker placement send a resolved
 * toolSurface.policy.pathScopePolicy. The admission frame is checked by the compiled predicate
 * validateWorkerAdmissionResponseFrame, not by the schema walker; when the two drifted, the
 * predicate rejected the schema-declared key while the walker reported no error, so the gateway
 * rejected the handshake "without a diagnosable field". This test fails if that drift returns,
 * and it fails if the frame is accepted for the wrong reason (a predicate that lets everything
 * through), which the second case pins with an undeclared nested key.
 */
describe("worker admission frame carrying the resolved path scope policy", () => {
  it("accepts the hello frame of a path-scoped model", () => {
    const surface = workerSurfaceForPathScopedModel();
    expect(Value.Check(WorkerToolSurfaceSchema, surface)).toBe(true);
    expect(validateWorkerAdmissionResponseFrame(response(hello({ toolSurface: surface })))).toBe(
      true,
    );
  });

  it("rejects the same surface once an undeclared nested policy key appears", () => {
    const surface = workerSurfaceForPathScopedModel();
    const mutated = {
      ...surface,
      policy: { ...surface.policy, undeclaredPolicyKey: true },
    };
    expect(Value.Check(WorkerToolSurfaceSchema, mutated)).toBe(false);
    expect(validateWorkerAdmissionResponseFrame(response(hello({ toolSurface: mutated })))).toBe(
      false,
    );
  });
});

function workerSurfaceForPathScopedModel() {
  return {
    generation: "gen-1",
    // The presentation builder leaves `forceDirectMessageTool` unresolved outside a live run,
    // so the closed schema needs the resolved boolean.
    presentation: {
      ...prepareAgentToolSurfacePresentation({
        config: {} as OpenClawConfig,
        agentId: "b",
        sessionKey: "agent:b:main",
        toolsEnabled: true,
        isRawModelRun: false,
        modelToolsEnabled: true,
      }),
      forceDirectMessageTool: false,
    },
    tools: [],
    policy: prepareCoreToolPolicy({
      config: {
        tools: { pathScopes: { byModel: { anthropic: { entries: [{ path: "/srv/private" }] } } } },
      } as unknown as OpenClawConfig,
      modelProvider: "anthropic",
      modelId: "claude-opus-5-5",
    }),
  };
}
