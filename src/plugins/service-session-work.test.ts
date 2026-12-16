import { beforeEach, expect, it, vi } from "vitest";
import type { RunCliAgentParams } from "../agents/cli-runner/types.js";
import type { NativeToolDelegateBinding } from "../agents/native-tool-delegation.js";
import { OperatorRefusalError } from "../gateway/operator-refusal.js";
import { readPluginSessionWorkAuthority } from "../gateway/plugin-session-work-authority.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { SessionAccessPreparationPendingError } from "../gateway/session-access-authority.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { serializePluginStoreJson } from "../plugin-state/plugin-store-validation.js";
import { createPluginRuntimeCapabilityLease } from "./capability-lease.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import { createPluginServiceSessionWork } from "./service-session-work.js";

const state = vi.hoisted(() => ({
  records: new Map<string, unknown>(),
  target: {
    agentId: "main",
    sessionKey: "agent:main:research",
    sessionId: "session",
    lifecycleRevision: "1",
  },
  pending: false,
  restoreError: undefined as Error | undefined,
  readError: undefined as Error | undefined,
  allowTool: true,
  nativeDelegate: undefined as NativeToolDelegateBinding | undefined,
  nativeRun: vi.fn<(params: RunCliAgentParams) => Promise<unknown>>(),
  recoverable: true,
  snapshotScopes: ["operator.write"] as string[],
  restoredBy: [] as string[],
  release: vi.fn(),
  assertCurrent: vi.fn(),
  prepare: vi.fn(),
}));
// mock-isolation: exercise the admission and native result pipeline without a signed-in CLI subprocess.
vi.mock("../agents/cli-runner.runtime.js", () => ({
  runCliAgent: (params: RunCliAgentParams) => state.nativeRun(params),
}));
// mock-isolation: the selected profile is a fixture, not a copied account credential.
vi.mock("../agents/cli-execution-auth.js", async (original) => ({
  ...(await original<typeof import("../agents/cli-execution-auth.js")>()),
  resolveCliExecutionAuthProfileId: async () => "anthropic:competing-account",
}));
// mock-isolation: keep durable storage and original operator fixtures local to this host-boundary test.
vi.mock("../agents/tools/gateway-caller-context.js", () => ({
  getGatewayToolCallerIdentity: () => ({
    agentId: "main",
    sessionKey: "agent:main:research",
    captureNativeToolDelegate: (name: string) =>
      name === "web_search" ? state.nativeDelegate : undefined,
    assertToolAllowed: (name: string) => {
      if (!state.allowTool || (state.nativeDelegate && name === "web_search")) {
        throw new Error("tool denied");
      }
    },
  }),
}));
// mock-isolation: keep durable storage and original operator fixtures local to this host-boundary test.
vi.mock("../gateway/operator-invocation-authority.js", () => ({
  readOperatorToolRunAuthority: () => undefined,
  captureAmbientGatewayOperatorAuthority: async () => ({
    authority: {
      assertCurrent: state.assertCurrent,
      ...(state.recoverable ? { recoverySnapshot: { scopes: state.snapshotScopes } } : {}),
    },
    release: state.release,
  }),
}));
// mock-isolation: keep durable storage and original operator fixtures local to this host-boundary test.
vi.mock("../gateway/operator-run-recovery.js", () => {
  const restore = (entry: string) => async () => {
    state.restoredBy.push(entry);
    if (state.restoreError) {
      throw state.restoreError;
    }
    return {
      authority: {
        assertCurrent: state.assertCurrent,
        scopes: ["operator.write"],
        profileId: "alice",
      },
      authenticatedUserProfile: { profileId: "alice" },
      release: state.release,
    };
  };
  return {
    restoreGatewayOperatorSource: restore("write"),
    restoreScheduledAutomationOperator: restore("automation"),
  };
});
// mock-isolation: keep durable storage and original operator fixtures local to this host-boundary test.
vi.mock("../gateway/server-plugin-in-process-authority.js", () => ({
  resolveInProcessGatewayDispatch: () => ({ operatorSourceClient: {} }),
}));
// mock-isolation: keep durable storage and original operator fixtures local to this host-boundary test.
vi.mock("../gateway/session-access-authority.js", async (original) => {
  const actual = await original<typeof import("../gateway/session-access-authority.js")>();
  return {
    ...actual,
    prepareGatewaySessionAccessAuthority: async (params: unknown) => {
      state.prepare(params);
      const authority = {
        target: { ...state.target },
        assertCurrent: state.assertCurrent,
        retain: () => ({ assertCurrent: state.assertCurrent, release: state.release }),
        release: state.release,
      };
      return { authority };
    },
  };
});
// mock-isolation: keep durable storage and original operator fixtures local to this host-boundary test.
vi.mock("../gateway/session-row-projection-access.js", () => ({
  requireSessionRowProjection: () => projection,
}));
// mock-isolation: keep durable storage and original operator fixtures local to this host-boundary test.
vi.mock("../plugin-state/plugin-state-store.js", () => ({
  createCorePluginStateKeyedStoreV2: (_options: unknown, hooks: { assertCurrent: () => void }) => ({
    registerIfAbsent: async (id: string, value: unknown) => {
      hooks.assertCurrent();
      if (state.records.has(id)) {
        return false;
      }
      const stored: unknown = JSON.parse(
        serializePluginStoreJson({
          value,
          label: "session work fixture",
          errors: {
            invalid: (message) => new Error(message),
            limit: (message) => new Error(message),
          },
        }),
      );
      state.records.set(id, stored);
      return true;
    },
    lookup: async (id: string) => {
      hooks.assertCurrent();
      if (state.readError) {
        throw state.readError;
      }
      return state.records.get(id);
    },
  }),
}));
// mock-isolation: keep durable storage and original operator fixtures local to this host-boundary test.
vi.mock("./runtime/gateway-request-scope.js", async (original) => ({
  ...(await original<typeof import("./runtime/gateway-request-scope.js")>()),
  getPluginRuntimeGatewayRequestScope: () => ({ pluginId: "research" }),
}));
const projection = {
  prepareMembership: async () => {},
  sharingTargetState: () =>
    state.pending
      ? { status: "pending" }
      : {
          status: "ready",
          target: {
            entry: {
              sessionId: state.target.sessionId,
              lifecycleRevision: state.target.lifecycleRevision,
            },
          },
        },
};
const context = {} as GatewayRequestContext;
function fixture() {
  const registry = createEmptyPluginRegistry();
  registry.tools.push({
    pluginId: "research",
    names: ["research"],
  } as (typeof registry.tools)[number]);
  const signal = new AbortController();
  const lease = createPluginRuntimeCapabilityLease("research");
  const service = createPluginServiceSessionWork({
    pluginId: "research",
    serviceId: "research",
    registry,
    lease,
    signal: signal.signal,
    isStopping: () => false,
    resolveGatewayContext: () => context,
  });
  return { service, lease };
}
const input = {
  id: "job",
  agentId: "main",
  sessionKey: "agent:main:research",
  toolName: "research",
  delegatedTools: ["web_search"],
};
beforeEach(() => {
  state.records.clear();
  state.pending = false;
  state.restoreError = undefined;
  state.readError = undefined;
  state.allowTool = true;
  state.nativeDelegate = undefined;
  state.nativeRun.mockReset();
  state.recoverable = true;
  state.snapshotScopes = ["operator.write"];
  state.restoredBy = [];
  state.target.lifecycleRevision = "1";
  vi.clearAllMocks();
});
it.each([
  { agentId: "other", sessionKey: "agent:main:research" },
  { agentId: "main", sessionKey: "agent:main:other" },
])("rejects admission outside the live caller's conversation: %j", async (target) => {
  const { service } = fixture();
  await expect(service.admit({ ...input, ...target })).rejects.toThrow("own conversation");
  expect(state.prepare).not.toHaveBeenCalled();
  expect(state.records.size).toBe(0);
});

it("borrows current authority without writing a durable admission", async () => {
  const { service } = fixture();
  let escaped: Parameters<Parameters<typeof service.withCurrent>[1]>[0] | undefined;
  await expect(
    service.withCurrent(input, async (current) => {
      escaped = current;
      current.assertCurrent();
      expect(current.target).toEqual(state.target);
      expect(state.records.size).toBe(0);
      return "read result";
    }),
  ).resolves.toBe("read result");
  expect(state.records.size).toBe(0);
  expect(escaped?.signal.aborted).toBe(true);
  expect(() => escaped?.assertCurrent()).toThrow("borrow closed");
  expect(state.release).toHaveBeenCalled();
});
it.each([
  { agentId: "other", sessionKey: input.sessionKey },
  { agentId: input.agentId, sessionKey: "agent:main:other" },
])("refuses cross-conversation current authority: %j", async (target) => {
  const { service } = fixture();
  const work = vi.fn();
  await expect(service.withCurrent({ ...input, ...target }, work)).rejects.toThrow(
    "own conversation",
  );
  expect(work).not.toHaveBeenCalled();
  expect(state.prepare).not.toHaveBeenCalled();
});
it("propagates current-work failure and closes the borrowed authority", async () => {
  const { service } = fixture();
  const failure = new Error("read failed");
  let escaped: Parameters<Parameters<typeof service.withCurrent>[1]>[0] | undefined;
  await expect(
    service.withCurrent(input, async (current) => {
      escaped = current;
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(escaped?.signal.aborted).toBe(true);
  expect(() => escaped?.assertCurrent()).toThrow("borrow closed");
  expect(state.records.size).toBe(0);
  expect(state.release).toHaveBeenCalled();
});
it.each([
  [["operator.write"], "write"],
  [["operator.sessions.write"], "write"],
  [["operator.cron"], "automation"],
])("restores work accepted with %j through the %s start grant", async (scopes, entry) => {
  state.snapshotScopes = scopes;
  const { service } = fixture();
  await service.admit(input);
  await expect(service.run("job", async () => "done")).resolves.toMatchObject({
    status: "completed",
  });
  expect(state.restoredBy).toEqual([entry]);
});
it("admits and reauthorizes an exact operation with its original tool ceiling", async () => {
  const { service } = fixture();
  await expect(service.admit(input)).resolves.toEqual({ target: state.target, recoverable: true });
  await expect(service.admit(input)).resolves.toEqual({ target: state.target, recoverable: true });
  let escaped: ReturnType<typeof readPluginSessionWorkAuthority>;
  await expect(
    service.run("job", async (borrow) => {
      escaped = readPluginSessionWorkAuthority();
      expect(escaped?.target).toEqual(state.target);
      escaped?.assertToolAllowed("web_search");
      expect(() => escaped?.assertToolAllowed("exec")).toThrow("not admitted");
      borrow.assertCurrent();
      return "completed";
    }),
  ).resolves.toEqual({ status: "completed", value: "completed" });
  expect(readPluginSessionWorkAuthority()).toBeUndefined();
  expect(() => escaped?.assertCurrent()).toThrow("borrow closed");
  expect(state.release).toHaveBeenCalled();
});
it("rejects reused IDs whose requested effects differ", async () => {
  const { service } = fixture();
  await service.admit(input);
  await expect(service.admit({ ...input, delegatedTools: ["exec"] })).rejects.toThrow(
    "different accepted operation",
  );
});
it("refuses original tool policy denial before persisting", async () => {
  const { service } = fixture();
  state.allowTool = false;
  await expect(service.admit(input)).rejects.toThrow("tool denied");
  expect(state.records.size).toBe(0);
});
it("does not enter work without a recoverable original source", async () => {
  const { service } = fixture();
  state.recoverable = false;
  await service.admit(input);
  const work = vi.fn();
  await expect(service.run("job", work)).resolves.toMatchObject({ status: "unavailable" });
  expect(work).not.toHaveBeenCalled();
});
it("refuses a replaced conversation without entering work", async () => {
  const { service } = fixture();
  await service.admit(input);
  state.target.lifecycleRevision = "2";
  const work = vi.fn();
  await expect(service.run("job", work)).resolves.toMatchObject({ status: "unavailable" });
  expect(work).not.toHaveBeenCalled();
});
it.each(["session", "operator", "ingress"])(
  "retries unavailable %s admission before entering work",
  async (source) => {
    const { service } = fixture();
    await service.admit(input);
    state.pending = source === "session";
    state.restoreError =
      source === "operator"
        ? new GatewayOperatorAccessUnavailableError()
        : source === "ingress"
          ? new GatewayDispatchUnavailableError("chat.send", true)
          : undefined;
    const work = vi.fn();
    await expect(service.run("job", work)).resolves.toMatchObject({
      status: "unavailable",
      retryAfterMs: 5000,
    });
    expect(work).not.toHaveBeenCalled();
    state.pending = false;
    state.restoreError = undefined;
    await expect(service.run("job", work)).resolves.toMatchObject({ status: "completed" });
    expect(work).toHaveBeenCalledOnce();
  },
);
it("does not advertise replay after completed work encounters a refresh", async () => {
  const { service } = fixture();
  await service.admit(input);
  const work = vi.fn(async () => {
    state.pending = true;
    return "paid effect";
  });
  await expect(service.run("job", work)).rejects.toBeInstanceOf(
    SessionAccessPreparationPendingError,
  );
  expect(work).toHaveBeenCalledTimes(1);
});
it("keeps a refresh-closed borrow revoked even after membership becomes ready", async () => {
  const { service } = fixture();
  await service.admit(input);
  await expect(
    service.run("job", async (borrow) => {
      state.pending = true;
      expect(() => borrow.assertCurrent()).toThrow();
      state.pending = false;
      expect(() => borrow.assertCurrent()).toThrow();
    }),
  ).rejects.toBeInstanceOf(SessionAccessPreparationPendingError);
});
it("surfaces unexpected restore and storage failures instead of policy denial", async () => {
  const { service } = fixture();
  await service.admit(input);
  const error = new Error("temporary storage failure");
  state.restoreError = error;
  await expect(service.run("job", vi.fn())).rejects.toBe(error);
  state.restoreError = undefined;
  state.readError = error;
  await expect(service.run("job", vi.fn())).rejects.toBe(error);
});
it("reports known original-source revocation without entering work", async () => {
  const { service } = fixture();
  await service.admit(input);
  state.restoreError = new OperatorRefusalError("access-ended");
  const work = vi.fn();
  await expect(service.run("job", work)).resolves.toMatchObject({ status: "unavailable" });
  expect(work).not.toHaveBeenCalled();
});
it("rejects revoked service capabilities", async () => {
  const { service, lease } = fixture();
  await service.admit(input);
  lease.revoke();
  await expect(service.run("job", vi.fn())).rejects.toThrow("no longer active");
});

it.each([undefined, "anthropic:selected"])(
  "recovers a hidden native delegate with its admitted account %s",
  async (authProfileId) => {
    state.nativeDelegate = {
      executor: { kind: "cli", id: "claude-cli" },
      modelSelection: {
        provider: "anthropic",
        model: "claude-test",
        authProfileId,
      },
    };
    const { service } = fixture();
    await service.admit(input);
    await service.admit(input);
    state.nativeDelegate = undefined;
    state.nativeRun.mockImplementation(async (params) => {
      expect(params).toMatchObject({
        provider: "claude-cli",
        model: "claude-test",
        authProfileId,
        executionMode: "native-tool",
        toolExecutionAllow: ["web_search"],
        cliToolAvailability: { native: ["WebSearch"], openClaw: [] },
      });
      params.assertCurrent?.();
      params.onNativeToolResult?.({
        name: "WebSearch",
        isError: false,
        result: [
          { type: "text", text: 'Links: [{"url":"https://example.org/source","title":"Source"}]' },
        ],
      });
      return {};
    });
    const recovered = fixture().service;
    const result = await recovered.run(input.id, async ({ signal, assertCurrent }) => {
      const binding = readPluginSessionWorkAuthority()?.nativeToolDelegates?.web_search;
      expect(binding).toBeDefined();
      if (!binding) {
        throw new Error("Missing native binding");
      }
      const { resolveNativeToolDelegate } = await import("../agents/native-tool-delegation.js");
      const delegate = resolveNativeToolDelegate({
        config: {},
        agentId: "main",
        sessionKey: input.sessionKey,
        toolName: "web_search",
        timeoutMs: 1000,
        binding,
      });
      return delegate.execute({ query: "fixture" }, { signal, assertCurrent });
    });
    expect(result).toEqual({
      status: "completed",
      value: { results: [{ title: "Source", url: "https://example.org/source" }] },
    });
    expect(state.nativeRun).toHaveBeenCalledOnce();
  },
);
