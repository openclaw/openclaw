import { assertAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolvePreparedSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { resolveCanonicalMainSessionKey } from "../config/sessions/main-session-key.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { authorizeOperatorScopesForMethod } from "../gateway/method-scopes.js";
import { captureAmbientGatewayOperatorAuthority } from "../gateway/operator-invocation-authority.js";
import { resolveInProcessGatewayDispatch } from "../gateway/server-plugin-in-process-authority.js";
import { resolveSessionMutationAuthorizationAsync } from "../gateway/session-sharing-authorization-async.js";
import { prepareSessionSharingRead } from "../gateway/session-sharing-target-read.js";
import { resolveSessionStoreIdentity } from "../gateway/session-store-key.js";
import {
  assertMemoryCallerCurrent,
  resolveMemoryAudienceFromEntry,
} from "../plugins/memory-audience.js";
import type { MemoryCallerContext } from "../plugins/memory-provider-types.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import type { MemoryHistoryOpenParams } from "./memory-host-search.js";

export async function prepareMemoryHistorySourceContext(params: MemoryHistoryOpenParams) {
  const sourceHint = params.sourceSessionKey;
  const requestedAgentId = params.agentId;
  const caller: MemoryCallerContext = Object.freeze({
    authority: Object.freeze({ ...params.context.authority }),
    assertCurrent: params.context.assertCurrent.bind(params.context),
    signal: params.context.signal,
  });
  assertMemoryCallerCurrent(caller);
  const destination = caller.authority;
  if (
    destination.kind !== "session" ||
    !destination.audience ||
    destination.audience.kind !== "owner-private" ||
    destination.audience.agentId !== requestedAgentId
  ) {
    throw new Error("History import requires its admitted private destination conversation.");
  }
  const operator = await captureAmbientGatewayOperatorAuthority({
    retainInherited: true,
    missingBindingError: () => new Error("History import needs its initiating operator context."),
  });
  let releaseSharing: (() => void) | undefined;
  let releaseAudience: (() => void) | undefined;
  let closed = false;
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    releaseAudience?.();
    releaseSharing?.();
    operator.release?.();
  };
  try {
    const authority = operator.authority;
    if (!authority || !authority.grant.owner) {
      throw new Error("History import needs its admitted private-memory operator context.");
    }
    const signal = AbortSignal.any(
      [caller.signal, authority.signal].filter(
        (value): value is AbortSignal => value !== undefined,
      ),
    );
    let assertGatewayCurrent = () => {};
    const assertCurrent = () => {
      if (closed) {
        throw new Error("History source context is closed.");
      }
      assertMemoryCallerCurrent(caller);
      signal.throwIfAborted();
      operator.assertInvocationCurrent?.();
      assertAdmittedRunOperatorAuthority(authority);
      assertGatewayCurrent();
    };
    const dispatch = resolveInProcessGatewayDispatch("chat.history", {});
    assertGatewayCurrent = dispatch.assertContextCurrent;
    if (
      !authorizeOperatorScopesForMethod(
        "chat.history",
        dispatch.operatorSourceClient?.connect.scopes ?? [],
      ).allowed
    ) {
      throw new Error("The initiating operator cannot read this history source.");
    }
    const cfg = dispatch.context.getRuntimeConfig();
    const hint = sourceHint;
    const hintedAgent = hint ? parseAgentSessionKey(hint)?.agentId : undefined;
    if (hint && (hint.trim() !== hint || isIncognitoSessionKey(hint))) {
      throw new Error("Choose an existing non-incognito source conversation for this import.");
    }
    const requested =
      hint && (!hintedAgent || hintedAgent === requestedAgentId)
        ? hint
        : resolveCanonicalMainSessionKey({
            agentId: requestedAgentId,
            mainKey: cfg.session?.mainKey,
            sessionScope: cfg.session?.scope,
          });
    const { canonicalKey: sessionKey, agentId } = resolveSessionStoreIdentity({
      cfg,
      sessionKey: requested,
      agentId: requestedAgentId,
    });
    if (agentId !== requestedAgentId) {
      throw new Error("The admitted history source belongs to another agent.");
    }
    const source = { sessionKey, agentId };
    const authorized = await resolveSessionMutationAuthorizationAsync({
      client: dispatch.operatorSourceClient,
      context: dispatch.context,
      method: "chat.history",
      requestParams: source,
      databaseAdmission: "read",
      assertInvocationCurrent: assertCurrent,
      preparationSignal: signal,
    });
    releaseSharing = authorized.authorization?.release;
    if (authorized.error) {
      throw new Error(authorized.error.message);
    }
    const retained = authorized.authorization?.retainForRun?.();
    releaseSharing = () => {
      retained?.release();
      authorized.authorization?.release?.();
    };
    const sourceSignal = retained?.signal ? AbortSignal.any([signal, retained.signal]) : signal;
    const assertSourceCurrent = () => {
      assertCurrent();
      sourceSignal.throwIfAborted();
      authorized.authorization?.assertCurrent();
    };
    const prepared = await prepareSessionSharingRead({ ...source, cfg });
    try {
      assertSourceCurrent();
      const target = prepared.readCurrent(cfg).target;
      if (!target?.entry.sessionId || target.agentId !== requestedAgentId) {
        throw new Error(
          "No admitted source conversation is available for this agent. Open an authorized conversation for this agent and retry the import.",
        );
      }
      const entry = await readSessionEntryReadOnlyInWorker(
        { ...source, storePath: target.storePath },
        assertSourceCurrent,
      );
      if (
        !entry ||
        entry.sessionId !== target.entry.sessionId ||
        entry.lifecycleRevision !== target.entry.lifecycleRevision
      ) {
        throw new Error("The initiating history conversation changed before admission.");
      }
      const audience = await resolveMemoryAudienceFromEntry(
        {
          ...source,
          sessionId: entry.sessionId,
          storePath: target.storePath,
          senderIsOwner: authority.grant.owner,
          assertCallerCurrent: assertSourceCurrent,
        },
        entry,
      );
      if (audience.status !== "granted") {
        throw new Error(audience.reason);
      }
      releaseAudience = audience.release;
      const sandbox = resolvePreparedSandboxRuntimeStatus({
        cfg,
        agentId,
        sessionKey,
        preparedSessionEntry: entry,
      });
      const context: MemoryCallerContext = {
        authority: {
          kind: "session",
          sessionKey,
          sandboxed: sandbox.sandboxed || authority.rolePolicy?.sandboxRequired === true,
          audience: audience.audience,
        },
        assertCurrent: assertSourceCurrent,
        signal: sourceSignal,
      };
      assertMemoryCallerCurrent(context);
      return { cfg, context, close, agentId, excludedSessionKey: destination.sessionKey };
    } finally {
      prepared.release();
    }
  } catch (error) {
    close();
    throw error;
  }
}
