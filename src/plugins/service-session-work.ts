import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  getGatewayToolCallerIdentity,
  withoutGatewayToolCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import { captureAmbientGatewayOperatorAuthority } from "../gateway/operator-invocation-authority.js";
import { OperatorRefusalError } from "../gateway/operator-refusal.js";
import { resolveGatewayOperatorRoleActor } from "../gateway/operator-role-policy.js";
import type { OperatorRunRecoverySnapshot } from "../gateway/operator-run-recovery-source.codec.js";
import {
  restoreGatewayOperatorSource,
  restoreScheduledAutomationOperator,
  type RestoredGatewayOperatorAuthority,
} from "../gateway/operator-run-recovery.js";
import { runWithOperatorToolGatewayAuthority } from "../gateway/operator-tool-gateway-authority.js";
import {
  runWithPluginSessionWorkAuthority,
  type PluginSessionWorkAuthority,
} from "../gateway/plugin-session-work-authority.js";
import type {
  GatewayContextResolver,
  GatewayRequestContext,
} from "../gateway/server-methods/types.js";
import { resolveInProcessGatewayDispatch } from "../gateway/server-plugin-in-process-authority.js";
import type { OperatorToolGatewayAuthority } from "../gateway/server-plugin-in-process-dispatch.types.js";
import { createSyntheticPluginRuntimeClient } from "../gateway/server-plugin-runtime-client.js";
import {
  prepareGatewaySessionAccessAuthority,
  SessionAccessPreparationPendingError,
  type GatewaySessionAccessAuthority,
} from "../gateway/session-access-authority.js";
import { SessionMutationAuthorizationChangedError } from "../gateway/session-mutation-authorization-error.js";
import { requireSessionRowProjection } from "../gateway/session-row-projection-access.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { createCorePluginStateKeyedStoreV2 } from "../plugin-state/plugin-state-store.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import type { PluginRuntimeCapabilityLease } from "./capability-lease.js";
import type { PluginRegistry } from "./registry-types.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
  withPluginRuntimePluginScope,
} from "./runtime/gateway-request-scope.js";
import type {
  PluginServiceSessionWorkContextV1,
  PluginServiceSessionWorkV1,
} from "./service-session-work.types.js";

type AcceptedWork = {
  target: PluginServiceSessionWorkContextV1["target"];
  toolName: string;
  tools: string[];
  nativeWebSearch?: import("../agents/isolated-completion-types.js").NativeWebSearchBinding;
  snapshot?: OperatorRunRecoverySnapshot;
};
class SessionWorkAuthorizationError extends Error {}

const retentionMs = 7 * 24 * 60 * 60_000;

export function createPluginServiceSessionWork(params: {
  pluginId: string;
  serviceId: string;
  registry: PluginRegistry;
  lease: PluginRuntimeCapabilityLease;
  signal: AbortSignal;
  isStopping: () => boolean;
  resolveGatewayContext?: GatewayContextResolver;
}): PluginServiceSessionWorkV1 {
  const invocation = new AsyncLocalStorage<{
    owner: GatewayRequestContext;
    current: PluginServiceSessionWorkContextV1;
    toolName: string;
    source: OperatorToolGatewayAuthority;
  }>();
  params.lease.retain(() => invocation.disable());
  const assertService = () => {
    params.lease.assertActive("session work");
    params.signal.throwIfAborted();
    if (params.isStopping()) {
      throw new Error("Plugin service session work is stopping");
    }
  };
  const namespace = createHash("sha256")
    .update(JSON.stringify([params.pluginId, params.serviceId]))
    .digest("hex");
  const store = (assertCurrent = assertService) =>
    createCorePluginStateKeyedStoreV2<AcceptedWork>(
      {
        ownerId: "core:plugin-session-work",
        namespace,
        maxEntries: 4096,
        overflowPolicy: "reject-new",
      },
      { assertCurrent },
    );
  const context = () => {
    assertService();
    const current = params.resolveGatewayContext?.();
    if (!current) {
      throw new Error("Session work requires its current Gateway");
    }
    return current;
  };
  const validateId = (id: string) => {
    if (!id || id.length > 256) {
      throw new Error("Session work requires a bounded logical operation ID");
    }
  };
  async function withInvocation<T>(
    input: Omit<Parameters<PluginServiceSessionWorkV1["admit"]>[0], "id">,
    work: (current: PluginServiceSessionWorkContextV1, record: AcceptedWork) => Promise<T>,
  ): Promise<T> {
    const owner = context();
    const scope = getPluginRuntimeGatewayRequestScope();
    if (
      scope?.pluginId !== params.pluginId ||
      !params.registry.tools.some(
        (entry) =>
          entry.pluginId === params.pluginId &&
          (entry.declaredNames?.has(input.toolName) ?? entry.names.includes(input.toolName)),
      )
    ) {
      throw new Error("Session work requires its registered tool owner");
    }
    const caller = getGatewayToolCallerIdentity();
    if (caller && (caller.agentId !== input.agentId || caller.sessionKey !== input.sessionKey)) {
      throw new Error("Session work must target the invoking agent's own conversation");
    }
    const captured = await captureAmbientGatewayOperatorAuthority({
      missingBindingError: () => new Error("Session work requires its original operator source"),
      retainInherited: true,
    });
    const active = new AbortController();
    const signal = AbortSignal.any([
      params.signal,
      active.signal,
      ...(scope?.signal ? [scope.signal] : []),
      ...(captured.authority?.signal ? [captured.authority.signal] : []),
    ]);
    let releaseSession: (() => void) | undefined;
    let releaseStop: (() => void) | undefined;
    let assertSession: (() => void) | undefined;
    try {
      const assertCurrent = () => {
        signal.throwIfAborted();
        assertService();
        if (context() !== owner) {
          throw new Error("Session work Gateway changed");
        }
        captured.assertInvocationCurrent?.();
        assertSession?.();
      };
      assertCurrent();
      const resolved = resolveInProcessGatewayDispatch("tools.invoke", input, {
        pluginRuntimeOwnerId: params.pluginId,
        resolveGatewayContext: params.resolveGatewayContext,
      });
      const nativeWebSearch =
        input.nativeWebSearch && caller?.nativeWebSearch
          ? Object.freeze({
              ...caller.nativeWebSearch,
              tools: Object.freeze([...caller.nativeWebSearch.tools]),
            })
          : undefined;
      if (input.nativeWebSearch && !nativeWebSearch?.tools.length) {
        throw new Error("The invoking runtime did not admit native web search.");
      }
      const tools = [...new Set([input.toolName, ...(input.delegatedTools ?? [])])];
      if (tools.length > 32 || tools.some((name) => !name || name.length > 256)) {
        throw new Error("Session work tool request exceeds its bound");
      }
      let target: AcceptedWork["target"] | undefined;
      for (const name of new Set([...tools, ...(nativeWebSearch ? ["web_search"] : [])])) {
        if (caller?.operationalRunInstance && !caller.assertToolAllowed) {
          throw new Error("Session work requires the original executable tool policy");
        }
        const nativeSearch = name === "web_search" && nativeWebSearch !== undefined;
        if (!nativeSearch || tools.includes(name)) {
          caller?.assertToolAllowed?.(name);
        }
        const prepared = await prepareGatewaySessionAccessAuthority({
          policy: { mode: "write", requiredTool: name },
          ...(nativeSearch ? { nativeWebSearch: true as const } : {}),
          methodOwner: { kind: "plugin", pluginId: params.pluginId },
          pluginRegistry: params.registry,
          requestParams: input,
          client: resolved.operatorSourceClient,
          context: owner,
          ownSessionOnly: false,
          assertInvocationCurrent: assertCurrent,
        });
        try {
          assertCurrent();
          prepared.authority.assertCurrent();
          if (name === input.toolName) {
            target = prepared.authority.target;
            const retained = prepared.authority.retain();
            releaseSession = retained.release;
            assertSession = retained.assertCurrent;
            const stopSignal = retained.signal;
            if (stopSignal) {
              const stop = () => active.abort(stopSignal.reason);
              stopSignal.addEventListener("abort", stop, { once: true });
              releaseStop = () => stopSignal.removeEventListener("abort", stop);
              if (stopSignal.aborted) {
                stop();
              }
            }
          }
        } finally {
          prepared.authority.release();
        }
      }
      if (!target) {
        throw new Error("Session work target was not admitted");
      }
      assertCurrent();
      const record: AcceptedWork = {
        ...(nativeWebSearch ? { nativeWebSearch } : {}),
        target: Object.freeze({ ...target }),
        toolName: input.toolName,
        tools,
        ...(captured.authority?.recoverySnapshot
          ? { snapshot: captured.authority.recoverySnapshot }
          : {}),
      };
      const current: PluginServiceSessionWorkContextV1 = Object.freeze({
        target: record.target,
        signal,
        assertCurrent,
        ...(caller?.nativeWebSearch ? { nativeWebSearch: true as const } : {}),
      });
      const client = resolved.operatorSourceClient;
      const value = await invocation.run(
        {
          owner,
          current,
          toolName: input.toolName,
          source: {
            authenticatedUserProfile: client.authenticatedUserProfile,
            scopes: [...(client.connect.scopes ?? [])],
            operatorRoleActor: resolveGatewayOperatorRoleActor(client),
            operatorRunAuthority: captured.authority,
            signal,
            assertCurrent,
          },
        },
        () =>
          withPluginRuntimeGatewayRequestScope(
            { ...scope, context: owner, resolveGatewayContext: params.resolveGatewayContext },
            () => work(current, record),
          ),
      );
      assertCurrent();
      return value;
    } finally {
      active.abort(new Error("Current session work borrow closed"));
      releaseStop?.();
      releaseSession?.();
      captured.release?.();
    }
  }
  return {
    version: 1,
    withCurrent: (input, work) => withInvocation(input, (current) => work(current)),
    async admit(input) {
      validateId(input.id);
      return withInvocation(input, async ({ assertCurrent }, record) => {
        const durable = store(assertCurrent);
        if (!(await durable.registerIfAbsent(input.id, record, { ttlMs: retentionMs }))) {
          const existing = await durable.lookup(input.id);
          assertCurrent();
          if (
            !existing ||
            !isDeepStrictEqual(existing.target, record.target) ||
            existing.toolName !== record.toolName ||
            !isDeepStrictEqual(existing.tools, record.tools) ||
            !isDeepStrictEqual(existing.nativeWebSearch, record.nativeWebSearch) ||
            !isDeepStrictEqual(existing.snapshot, record.snapshot)
          ) {
            throw new Error("Session work ID belongs to a different accepted operation");
          }
        }
        return { target: record.target, recoverable: record.snapshot !== undefined };
      });
    },
    async run(id, work, options) {
      validateId(id);
      const foreground = options?.foreground === true ? invocation.getStore() : undefined;
      if (options?.foreground === true && !foreground) {
        throw new Error("Foreground session work requires an active current-work borrow.");
      }
      const owner = context();
      const assertOwner = () => {
        assertService();
        foreground?.current.assertCurrent();
        if (context() !== owner || (foreground && foreground.owner !== owner)) {
          throw new Error("Session work Gateway changed");
        }
      };
      const durable = store(assertOwner);
      const accepted = await durable.lookup(id);
      assertOwner();
      if (!accepted || (!accepted.snapshot && !foreground)) {
        return {
          status: "unavailable",
          reason: "Original source has no restart-recoverable authority",
        };
      }
      const projection = requireSessionRowProjection(owner);
      const assertTarget = () => {
        assertOwner();
        if (requireSessionRowProjection(owner) !== projection) {
          throw new Error("Session work projection changed");
        }
        const state = projection.sharingTargetState({
          agentId: accepted.target.agentId,
          key: accepted.target.sessionKey,
        });
        if (state.status === "pending") {
          throw new SessionAccessPreparationPendingError();
        }
        const current = state.status === "ready" ? state.target : undefined;
        if (
          !current ||
          current.entry.sessionId !== accepted.target.sessionId ||
          current.entry.lifecycleRevision !== accepted.target.lifecycleRevision
        ) {
          throw new SessionWorkAuthorizationError(
            "Session work conversation is unavailable or changed",
          );
        }
      };
      let restored: RestoredGatewayOperatorAuthority | undefined;
      let session: Awaited<ReturnType<typeof prepareGatewaySessionAccessAuthority>> | undefined;
      const active = new AbortController();
      let nativeSearch: ReturnType<GatewaySessionAccessAuthority["retain"]> | undefined;
      const stopNativeSearch = () => active.abort(nativeSearch?.signal.reason);
      let started = false;
      let assertBorrow = () => {
        assertTarget();
        active.signal.throwIfAborted();
      };
      try {
        const latest = await durable.lookup(id);
        assertOwner();
        if (
          foreground &&
          (foreground.toolName !== accepted.toolName ||
            !isDeepStrictEqual(foreground.current.target, accepted.target))
        ) {
          throw new SessionWorkAuthorizationError(
            "Current borrow does not own this accepted target.",
          );
        }
        await projection.prepareMembership();
        assertTarget();
        if (!isDeepStrictEqual(latest, accepted)) {
          throw new SessionWorkAuthorizationError("Accepted source no longer owns this work");
        }
        const { snapshot } = accepted;
        if (snapshot) {
          const restore = { context: owner, agentId: accepted.target.agentId };
          restored = operatorScopeSatisfied("operator.sessions.write", snapshot.scopes)
            ? await restoreGatewayOperatorSource({
                ...restore,
                snapshot,
                assertCurrent: assertOwner,
              })
            : await restoreScheduledAutomationOperator({
                ...restore,
                source: { kind: "gateway", snapshot },
                assertCurrent: assertOwner,
              });
        }
        const selectedSource = snapshot
          ? {
              authenticatedUserProfile: restored!.authenticatedUserProfile,
              scopes: restored!.authority.scopes,
              operatorRoleActor: {
                kind: "operator" as const,
                profileId: restored!.authority.profileId,
              },
              operatorRunAuthority: restored!.authority,
            }
          : foreground!.source;
        const signal = AbortSignal.any([
          params.signal,
          active.signal,
          ...(selectedSource.operatorRunAuthority?.signal
            ? [selectedSource.operatorRunAuthority.signal]
            : []),
          ...(foreground ? [foreground.current.signal] : []),
        ]);
        const assertCurrent = () => {
          try {
            signal.throwIfAborted();
            assertBorrow();
          } catch (error) {
            if (error instanceof SessionAccessPreparationPendingError) {
              active.abort(error);
            }
            throw error;
          }
        };
        const current: PluginServiceSessionWorkContextV1 = Object.freeze({
          target: Object.freeze({ ...accepted.target }),
          ...(accepted.nativeWebSearch ? { nativeWebSearch: true as const } : {}),
          signal,
          assertCurrent,
        });
        const execution: PluginSessionWorkAuthority = {
          ...current,
          nativeWebSearchBinding: accepted.nativeWebSearch,
          pluginId: params.pluginId,
          context: owner,
          assertToolAllowed: (name: string) => {
            assertCurrent();
            if (!accepted.tools.includes(name)) {
              throw new Error("Tool was not admitted by this operation's original source");
            }
          },
        };
        const source = { ...selectedSource, signal, assertCurrent };
        const client = createSyntheticPluginRuntimeClient({
          ...source,
          scopes: [...source.scopes],
          pluginRuntimeOwnerId: params.pluginId,
        });
        const runInScope = <T>(run: () => T): T =>
          withoutGatewayToolCallerIdentity(() =>
            withPluginRuntimeGatewayRequestScope(
              {
                client,
                context: owner,
                resolveGatewayContext: params.resolveGatewayContext,
                signal,
                isWebchatConnect: () => false,
              },
              () =>
                withPluginRuntimePluginScope(
                  { pluginId: params.pluginId },
                  () =>
                    runWithPluginSessionWorkAuthority(execution, () =>
                      runWithOperatorToolGatewayAuthority(source, run),
                    ),
                  params.registry,
                ),
            ),
          );
        if (accepted.nativeWebSearch) {
          let authorization: Promise<void> | undefined;
          execution.authorizeNativeWebSearch = () => {
            assertCurrent();
            return (authorization ??= runInScope(async () => {
              const search = await prepareGatewaySessionAccessAuthority({
                policy: { mode: "write", requiredTool: "web_search" },
                nativeWebSearch: true,
                methodOwner: { kind: "plugin", pluginId: params.pluginId },
                pluginRegistry: params.registry,
                requestParams: accepted.target,
                client,
                context: owner,
                ownSessionOnly: false,
                assertInvocationCurrent: assertTarget,
              });
              try {
                assertCurrent();
                nativeSearch = search.authority.retain();
                nativeSearch.signal.addEventListener("abort", stopNativeSearch, { once: true });
                if (nativeSearch.signal.aborted) {
                  stopNativeSearch();
                }
                assertCurrent();
              } finally {
                search.authority.release();
              }
            }));
          };
        }
        session = await runInScope(() =>
          prepareGatewaySessionAccessAuthority({
            policy: { mode: "write", requiredTool: accepted.toolName },
            methodOwner: { kind: "plugin", pluginId: params.pluginId },
            pluginRegistry: params.registry,
            requestParams: accepted.target,
            client,
            context: owner,
            ownSessionOnly: false,
            assertInvocationCurrent: assertTarget,
          }),
        );
        const retained = session.authority.retain();
        session.authority.release();
        session = undefined;
        assertBorrow = () => {
          assertTarget();
          active.signal.throwIfAborted();
          retained.assertCurrent();
          nativeSearch?.assertCurrent();
        };
        const stop = () => active.abort(retained.signal?.reason);
        retained.signal?.addEventListener("abort", stop, { once: true });
        if (retained.signal?.aborted) {
          stop();
        }
        try {
          assertCurrent();
          started = true;
          const value = await runInScope(() => work(current));
          assertCurrent();
          return { status: "completed", value };
        } finally {
          retained.signal?.removeEventListener("abort", stop);
          retained.release();
        }
      } catch (error) {
        if (started) {
          throw error;
        }
        if (
          isOperatorAuthorityUnavailable(error) ||
          (error instanceof GatewayDispatchUnavailableError && error.retryable) ||
          error instanceof SessionAccessPreparationPendingError ||
          active.signal.reason instanceof SessionAccessPreparationPendingError
        ) {
          assertOwner();
          return {
            status: "unavailable",
            reason: "Operator or session access is refreshing",
            retryAfterMs: 5000,
          };
        }
        if (
          !(error instanceof SessionMutationAuthorizationChangedError) &&
          !(error instanceof OperatorRefusalError) &&
          !(error instanceof SessionWorkAuthorizationError)
        ) {
          throw error;
        }
        assertOwner();
        return {
          status: "unavailable",
          reason: "Original source or current session policy no longer authorizes this operation",
        };
      } finally {
        active.abort(new Error("Session work borrow closed"));
        nativeSearch?.signal.removeEventListener("abort", stopNativeSearch);
        nativeSearch?.release();
        session?.authority.release();
        restored?.release();
      }
    },
  };
}
