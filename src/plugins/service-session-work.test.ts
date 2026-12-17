import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { OperatorRefusalError } from "../gateway/operator-refusal.js";
import { readOperatorToolGatewayAuthority } from "../gateway/operator-tool-gateway-authority.js";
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
  sessionStop: new AbortController(),
  nativeSearchStop: new AbortController(),
  retainNativeSearch: vi.fn(),
  releaseNativeSearch: vi.fn(),
  releaseNativeSearchPreparation: vi.fn(),
  assertNativeSearchCurrent: vi.fn(),
  allowTool: true,
  allowNativeSearch: true,
  hiddenSearch: false,
  nativeWebSearch: undefined as
    | import("../agents/isolated-completion-types.js").NativeWebSearchBinding
    | undefined,
  recoverable: true,
  snapshotScopes: ["operator.write"] as string[],
  restoredBy: [] as string[],
  release: vi.fn(),
  assertCurrent: vi.fn(),
  prepare: vi.fn(),
}));
// mock-isolation: keep durable storage and original operator fixtures local to this host-boundary test.
vi.mock("../agents/tools/gateway-caller-context.js", async (original) => ({
  ...(await original<typeof import("../agents/tools/gateway-caller-context.js")>()),
  getGatewayToolCallerIdentity: () => ({
    agentId: "main",
    sessionKey: "agent:main:research",
    nativeWebSearch: state.nativeWebSearch,
    assertToolAllowed: (name: string) => {
      if (!state.allowTool || (name === "web_search" && state.hiddenSearch)) {
        throw new Error("tool denied");
      }
    },
  }),
}));
// mock-isolation: keep durable storage and original operator fixtures local to this host-boundary test.
vi.mock("../gateway/operator-invocation-authority.js", () => ({
  captureAmbientGatewayOperatorAuthority: async () => ({
    authority: {
      profileId: "current-controller",
      scopes: ["operator.write"],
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
  resolveInProcessGatewayDispatch: () => ({
    operatorSourceClient: {
      authenticatedUserProfile: { profileId: "current-controller" },
      connect: { scopes: ["operator.write"] },
      internal: { operatorRoleActor: { kind: "operator", profileId: "current-controller" } },
    },
  }),
}));
// mock-isolation: keep durable storage and original operator fixtures local to this host-boundary test.
vi.mock("../gateway/session-access-authority.js", async (original) => {
  const actual = await original<typeof import("../gateway/session-access-authority.js")>();
  return {
    ...actual,
    prepareGatewaySessionAccessAuthority: async (params: unknown) => {
      await state.prepare(params);
      const nativeSearch = Boolean(
        params &&
        typeof params === "object" &&
        "nativeWebSearch" in params &&
        params.nativeWebSearch,
      );
      if (nativeSearch && !state.allowNativeSearch) {
        throw new Error("native search denied");
      }
      const authority = {
        target: { ...state.target },
        assertCurrent: state.assertCurrent,
        retain: () => {
          if (nativeSearch) {
            state.retainNativeSearch();
          }
          return {
            signal: nativeSearch ? state.nativeSearchStop.signal : state.sessionStop.signal,
            assertCurrent: nativeSearch ? state.assertNativeSearchCurrent : state.assertCurrent,
            release: nativeSearch ? state.releaseNativeSearch : state.release,
          };
        },
        release: nativeSearch ? state.releaseNativeSearchPreparation : state.release,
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
      const json = serializePluginStoreJson({
        value,
        label: "accepted work",
        errors: {
          invalid: (message) => new Error(message),
          limit: (message) => new Error(message),
        },
      });
      state.records.set(id, JSON.parse(json));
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
function nativeSearchBinding(authProfileId?: string): NonNullable<typeof state.nativeWebSearch> {
  return {
    backendId: "fixture-cli",
    provider: "fixture",
    model: "selected",
    ...(authProfileId ? { authProfileId } : {}),
    tools: ["Search"],
  };
}

beforeEach(() => {
  state.records.clear();
  state.pending = false;
  state.restoreError = undefined;
  state.readError = undefined;
  state.sessionStop = new AbortController();
  state.nativeSearchStop = new AbortController();
  state.prepare.mockReset();
  state.assertNativeSearchCurrent.mockReset();
  state.allowTool = true;
  state.allowNativeSearch = true;
  state.hiddenSearch = false;
  state.nativeWebSearch = undefined;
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
  await service.withCurrent(input, () =>
    service.run(
      "job",
      async () => {
        expect(readOperatorToolGatewayAuthority()?.operatorRunAuthority?.profileId).toBe("alice");
      },
      { foreground: true },
    ),
  );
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
it("requires a live foreground borrow for genuinely nonrecoverable accepted work", async () => {
  const { service } = fixture();
  state.recoverable = false;
  state.nativeWebSearch = nativeSearchBinding("fixture:original");
  const original = state.nativeWebSearch;
  await service.admit({ ...input, nativeWebSearch: true, delegatedTools: ["web_fetch"] });
  state.nativeWebSearch = undefined;
  const work = vi.fn(async () => {
    expect(readPluginSessionWorkAuthority()?.nativeWebSearchBinding).toEqual(original);
    expect(readOperatorToolGatewayAuthority()?.operatorRunAuthority?.profileId).toBe(
      "current-controller",
    );
    await readPluginSessionWorkAuthority()?.authorizeNativeWebSearch?.();
    return "foreground result";
  });
  await expect(service.run("job", work)).resolves.toMatchObject({ status: "unavailable" });
  await expect(service.run("job", work, { foreground: true })).rejects.toThrow(
    "active current-work borrow",
  );
  expect(work).not.toHaveBeenCalled();
  await service.withCurrent(input, async () => {
    await expect(service.run("job", work, { foreground: true })).resolves.toEqual({
      status: "completed",
      value: "foreground result",
    });
    expect(state.restoredBy).toEqual([]);
    state.records.clear();
    await expect(service.run("job", work, { foreground: true })).resolves.toMatchObject({
      status: "unavailable",
    });
    expect(work).toHaveBeenCalledOnce();
    const other = fixture();
    await expect(other.service.run("job", work, { foreground: true })).rejects.toThrow(
      "active current-work borrow",
    );
  });
  await expect(service.run("job", work, { foreground: true })).rejects.toThrow(
    "active current-work borrow",
  );
});
it("refuses a replaced conversation without entering work", async () => {
  const { service } = fixture();
  await service.admit(input);
  state.target.lifecycleRevision = "2";
  const work = vi.fn();
  await expect(service.run("job", work)).resolves.toMatchObject({ status: "unavailable" });
  await service.withCurrent(input, async () => {
    await expect(service.run("job", work, { foreground: true })).resolves.toMatchObject({
      status: "unavailable",
    });
  });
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
  await service.withCurrent(input, async () => {
    await expect(service.run("job", work, { foreground: true })).resolves.toMatchObject({
      status: "unavailable",
    });
  });
  expect(work).not.toHaveBeenCalled();
});
it("rejects revoked service capabilities", async () => {
  const { service, lease } = fixture();
  await service.admit(input);
  lease.revoke();
  await expect(service.run("job", vi.fn())).rejects.toThrow("no longer active");
});

it.each([undefined, "fixture:original"])(
  "retains native selection %s through receipt storage and recovery without granting hidden invocation",
  async (authProfileId) => {
    const { service } = fixture();
    state.hiddenSearch = true;
    state.nativeWebSearch = nativeSearchBinding(authProfileId);
    const native = { ...input, nativeWebSearch: true as const, delegatedTools: ["web_fetch"] };
    await service.withCurrent(
      { agentId: input.agentId, sessionKey: input.sessionKey, toolName: input.toolName },
      async (current) => {
        expect(current.nativeWebSearch).toBe(true);
        await service.admit(native);
        await service.admit(native);
      },
    );
    const original = state.nativeWebSearch;
    state.nativeWebSearch = { ...original, authProfileId: "fixture:other" };
    await expect(service.admit(native)).rejects.toThrow("different accepted operation");
    state.prepare.mockClear();
    state.releaseNativeSearchPreparation.mockClear();
    using addStop = vi.spyOn(state.nativeSearchStop.signal, "addEventListener");
    using removeStop = vi.spyOn(state.nativeSearchStop.signal, "removeEventListener");
    await service.run(input.id, async () => {
      const recovered = readPluginSessionWorkAuthority();
      expect(recovered?.nativeWebSearchBinding).toEqual(original);
      recovered?.assertToolAllowed("web_fetch");
      expect(() => recovered?.assertToolAllowed("web_search")).toThrow("not admitted");
      await Promise.all([
        recovered?.authorizeNativeWebSearch?.(),
        recovered?.authorizeNativeWebSearch?.(),
      ]);
      await recovered?.authorizeNativeWebSearch?.();
      expect(state.prepare).toHaveBeenCalledTimes(2);
      expect(state.retainNativeSearch).toHaveBeenCalledOnce();
      expect(state.releaseNativeSearchPreparation).toHaveBeenCalledOnce();
      expect(state.releaseNativeSearch).not.toHaveBeenCalled();
      recovered?.assertToolAllowed("web_fetch");
      expect(() => recovered?.assertToolAllowed("web_search")).toThrow("not admitted");
    });
    expect(state.releaseNativeSearch).toHaveBeenCalledOnce();
    expect(addStop).toHaveBeenCalledExactlyOnceWith("abort", expect.any(Function), { once: true });
    expect(removeStop).toHaveBeenCalledExactlyOnceWith("abort", addStop.mock.calls[0]?.[1]);
    state.allowNativeSearch = false;
    await expect(service.run(input.id, async () => "cancelled")).resolves.toMatchObject({
      status: "completed",
      value: "cancelled",
    });
    await expect(
      service.run(input.id, async () => {
        await readPluginSessionWorkAuthority()?.authorizeNativeWebSearch?.();
      }),
    ).rejects.toThrow("native search denied");
    state.nativeWebSearch = undefined;
    await expect(service.admit({ ...native, id: "not-admitted" })).rejects.toThrow("did not admit");
  },
);

it.each(["stop", "liveness"])(
  "ends recovered work on search-specific owner %s without readmitting search",
  async (mode) => {
    const { service } = fixture();
    state.nativeWebSearch = nativeSearchBinding();
    await service.admit({ ...input, nativeWebSearch: true, delegatedTools: ["web_fetch"] });
    state.prepare.mockClear();
    const reason = new Error("native search access ended");
    using addStop = vi.spyOn(state.nativeSearchStop.signal, "addEventListener");
    using removeStop = vi.spyOn(state.nativeSearchStop.signal, "removeEventListener");
    await expect(
      service.run(input.id, async (current) => {
        const recovered = readPluginSessionWorkAuthority();
        await recovered?.authorizeNativeWebSearch?.();
        if (mode === "stop") {
          state.nativeSearchStop.abort(reason);
          expect(current.signal.reason).toBe(reason);
        } else {
          state.assertNativeSearchCurrent.mockImplementation(() => {
            throw reason;
          });
        }
        expect(state.sessionStop.signal.aborted).toBe(false);
        expect(() => current.assertCurrent()).toThrow(reason);
        expect(() => recovered?.assertToolAllowed("web_fetch")).toThrow(reason);
        await expect((async () => recovered?.authorizeNativeWebSearch?.())()).rejects.toBe(reason);
      }),
    ).rejects.toBe(reason);
    expect(state.prepare).toHaveBeenCalledTimes(2);
    expect(state.retainNativeSearch).toHaveBeenCalledOnce();
    expect(state.releaseNativeSearch).toHaveBeenCalledOnce();
    expect(addStop).toHaveBeenCalledExactlyOnceWith("abort", expect.any(Function), { once: true });
    expect(removeStop).toHaveBeenCalledExactlyOnceWith("abort", addStop.mock.calls[0]?.[1]);
  },
);

it("releases late search preparation without retaining a closed recovered borrow", async () => {
  const { service } = fixture();
  state.nativeWebSearch = nativeSearchBinding();
  await service.admit({ ...input, nativeWebSearch: true, delegatedTools: ["web_fetch"] });
  state.prepare.mockClear();
  state.releaseNativeSearchPreparation.mockClear();
  const entered = createDeferred();
  const finish = createDeferred();
  let pending: Promise<void> | undefined;
  using addStop = vi.spyOn(state.nativeSearchStop.signal, "addEventListener");
  await expect(
    service.run(input.id, async () => {
      state.prepare.mockImplementationOnce(() => {
        entered.resolve();
        return finish.promise;
      });
      pending = readPluginSessionWorkAuthority()?.authorizeNativeWebSearch?.();
      await entered.promise;
      return "closed";
    }),
  ).resolves.toMatchObject({ status: "completed", value: "closed" });
  finish.resolve();
  await expect(pending).rejects.toThrow("borrow closed");
  expect(state.prepare).toHaveBeenCalledTimes(2);
  expect(state.retainNativeSearch).not.toHaveBeenCalled();
  expect(state.releaseNativeSearchPreparation).toHaveBeenCalledOnce();
  expect(state.releaseNativeSearch).not.toHaveBeenCalled();
  expect(addStop).not.toHaveBeenCalled();
});

it("propagates session access-loss stop through foreground control and saved execution", async () => {
  const { service } = fixture();
  await service.admit(input);
  const reason = new Error("session access ended");
  const controlStop = state.sessionStop;
  await expect(
    service.withCurrent(input, async (current) => {
      state.sessionStop = new AbortController();
      await service.run(
        "job",
        async (executing) => {
          const ended = new Promise<void>((resolve) => {
            executing.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          controlStop.abort(reason);
          expect(current.signal.reason).toBe(reason);
          expect(executing.signal.reason).toBe(reason);
          expect(state.sessionStop.signal.aborted).toBe(false);
          await ended;
        },
        { foreground: true },
      );
    }),
  ).rejects.toBe(reason);
});
