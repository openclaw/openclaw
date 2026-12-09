import { randomUUID } from "node:crypto";
import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { intersectParticipationCeilings } from "../agents/participation-ceiling.js";
import { ToolAuthorizationError } from "../agents/tool-input-error.js";
import { createSessionWorkStartChangedError } from "../config/sessions/lifecycle.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { buildSessionCreationStamp } from "../config/sessions/session-entry-provenance.js";
import { isSessionParticipationSourceTarget } from "../config/sessions/session-participation-source.js";
import {
  composeSessionSourceAssertion,
  createDynamicSessionSourceAssertion,
  type SessionSourceAssertion,
  sessionEntryCommitGuardOptions,
} from "../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { authorizeGatewaySessionCreation, resolveCreatorSandbox } from "./operator-role-policy.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import { resolveOperatorSessionCreation } from "./session-creation-provenance.js";
import { readSessionDelegatedParticipation } from "./session-principal-run-authority.js";
import { authorizeSessionAgentRun } from "./session-sharing-policy.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

/** Leave ordinary creation attribution unchanged unless the authenticated person requires isolation. */
export function resolveSandboxedSessionCreation(
  client: Parameters<typeof resolveOperatorSessionCreation>[0],
  cfg: OpenClawConfig,
): ReturnType<typeof resolveOperatorSessionCreation> | undefined {
  const creation = resolveOperatorSessionCreation(client);
  return resolveCreatorSandbox(cfg, creation) === "required"
    ? { ...creation, sandbox: "required" }
    : undefined;
}

/** Call placement resolves/create-on-run through the same authenticated session owner. */
export async function prepareAcceptedCallSessionTarget(params: {
  authority: AdmittedRunOperatorAuthority;
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  signal: AbortSignal;
  assertCurrent: () => void;
}) {
  const selected = await loadGatewaySessionEntryReadOnlyInWorker({
    cfg: params.cfg,
    key: params.sessionKey,
    agentId: params.agentId,
    assertActive: params.assertCurrent,
    signal: params.signal,
  });
  const target = { agentId: selected.agentId, sessionKey: selected.canonicalKey };
  const admitted = prepareGatewayOperatorSessionRun({
    ...params,
    ...target,
    currentSource: () => ({
      abortSignal: params.signal,
      assertSourceCurrent: params.assertCurrent,
    }),
  });
  const client = createSyntheticPluginRuntimeClient({
    operatorRoleActor: { kind: "operator", profileId: params.authority.profileId },
    operatorRunAuthority: params.authority,
    scopes: [...params.authority.scopes],
  });
  const creation =
    admitted.creation ??
    resolveOperatorSessionCreation({
      ...client,
      authenticatedUserProfile: { profileId: params.authority.profileId },
    });
  const initial = {
    sessionId: randomUUID(),
    updatedAt: Date.now(),
    ...buildSessionCreationStamp(creation),
  };
  const entry = await patchSessionEntryCore(
    { ...target, storePath: selected.storePath },
    (_entry, context) => {
      admitted.assertAuthorized(context.existingEntry);
      return context.existingEntry ?? initial;
    },
    {
      fallbackEntry: initial,
      replaceEntry: true,
      requireWriteSuccess: true,
      ...sessionEntryCommitGuardOptions(admitted.assertCurrent),
    },
  );
  if (!entry) {
    throw createSessionWorkStartChangedError(params.sessionKey);
  }
  admitted.assertAuthorized(entry);
  return {
    ...target,
    sessionId: entry.sessionId,
    ...(entry.lifecycleRevision ? { lifecycleRevision: entry.lifecycleRevision } : {}),
  };
}

/** Private service admission uses the registered plugin's ordinary agent route. */
export async function prepareAcceptedPluginCallSessionTarget(params: {
  pluginId: string;
  resolveGatewayContext: GatewayContextResolver;
  agentId: string;
  sessionKey: string;
  signal: AbortSignal;
  assertCurrent: () => void;
}) {
  const [
    { withInProcessGatewayDispatch },
    { authorizeGatewayRequestPreDispatch },
    { createRequestGatewayMethodRegistry },
  ] = await Promise.all([
    import("./server-plugin-in-process-dispatch.js"),
    import("./server-methods/request-authorization.js"),
    import("./server-methods.js"),
  ]);
  params.assertCurrent();
  return withInProcessGatewayDispatch(
    "agent",
    { agentId: params.agentId, sessionKey: params.sessionKey },
    {
      pluginRuntimeOwnerId: params.pluginId,
      resolveGatewayContext: params.resolveGatewayContext,
    },
    async (resolved) => {
      const assertCurrent = () => {
        params.signal.throwIfAborted();
        params.assertCurrent();
        resolved.assertContextCurrent();
        resolved.assertInvocationCurrent();
      };
      const cfg =
        resolved.context.getCommittedRuntimeConfig?.() ?? resolved.context.getRuntimeConfig();
      const selected = await loadGatewaySessionEntryReadOnlyInWorker({
        cfg,
        key: params.sessionKey,
        agentId: params.agentId,
        assertActive: assertCurrent,
        signal: params.signal,
      });
      const target = { agentId: selected.agentId, sessionKey: selected.canonicalKey };
      const authorized = await authorizeGatewayRequestPreDispatch({
        method: "agent",
        requestParams: target,
        client: resolved.client,
        context: resolved.context,
        methodRegistry:
          resolved.context.getGatewayMethodRegistry?.() ?? createRequestGatewayMethodRegistry(),
        hasCurrentClientAuthority: resolved.hasCurrentClientAuthority,
        assertInvocationCurrent: assertCurrent,
      });
      try {
        assertCurrent();
        if (authorized.error) {
          throw new ToolAuthorizationError(authorized.error.message);
        }
        const assertCommit = () => {
          assertCurrent();
          authorized.sessionMutationAuthorization?.assertCurrent();
          authorized.sessionAccessAuthority?.assertCurrent();
        };
        const initial = {
          sessionId: randomUUID(),
          updatedAt: Date.now(),
          ...buildSessionCreationStamp(resolveOperatorSessionCreation(resolved.client)),
        };
        const entry = await patchSessionEntryCore(
          { ...target, storePath: selected.storePath },
          (_entry, context) => {
            assertCommit();
            const error = context.existingEntry
              ? authorizeSessionAgentRun({
                  cfg,
                  client: resolved.client,
                  target: {
                    agentId: target.agentId,
                    canonicalKey: target.sessionKey,
                    entry: context.existingEntry,
                  },
                })
              : authorizeGatewaySessionCreation({
                  cfg,
                  client: resolved.client,
                  agentId: target.agentId,
                });
            if (error) {
              throw new ToolAuthorizationError(error.message);
            }
            return context.existingEntry ?? initial;
          },
          {
            fallbackEntry: initial,
            replaceEntry: true,
            requireWriteSuccess: true,
            ...sessionEntryCommitGuardOptions(assertCommit),
          },
        );
        if (!entry) {
          throw createSessionWorkStartChangedError(params.sessionKey);
        }
        return {
          ...target,
          sessionId: entry.sessionId,
          ...(entry.lifecycleRevision ? { lifecycleRevision: entry.lifecycleRevision } : {}),
        };
      } finally {
        authorized.sessionMutationAuthorization?.release?.();
        authorized.sessionAccessAuthority?.release();
      }
    },
  );
}

/** Binds create-on-run provenance and row admission to the original operator. */
export function prepareGatewayOperatorSessionRun(params: {
  authority: AdmittedRunOperatorAuthority;
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  currentSource: () => {
    abortSignal?: AbortSignal;
    assertSourceCurrent?: SessionSourceAssertion;
  };
}) {
  assertAdmittedRunOperatorAuthority(params.authority);
  const source = createDynamicSessionSourceAssertion(
    () => params.currentSource().assertSourceCurrent,
    () => {
      throw createSessionWorkStartChangedError(params.sessionKey);
    },
  );
  const assertCurrent = composeSessionSourceAssertion([source], (assertSources) => {
    params.currentSource().abortSignal?.throwIfAborted();
    assertSources();
  });
  assertCurrent();
  const client = createSyntheticPluginRuntimeClient({
    operatorRoleActor: { kind: "operator", profileId: params.authority.profileId },
    operatorRunAuthority: params.authority,
    scopes: [...params.authority.scopes],
  });
  const creation = resolveSandboxedSessionCreation(
    { ...client, authenticatedUserProfile: { profileId: params.authority.profileId } },
    params.cfg,
  );
  return {
    creation: creation ? { ...creation, via: "run" as const } : undefined,
    assertCurrent,
    assertAuthorized: (entry: SessionEntry | undefined) => {
      assertCurrent();
      const child = readSessionDelegatedParticipation(entry);
      if (child) {
        const admitted = params.authority.participationCeiling;
        if (!admitted?.source || admitted.source.agentId !== params.agentId) {
          throw new ToolAuthorizationError("Participant child has no original-source authority.");
        }
        intersectParticipationCeilings(child, admitted);
        return;
      }
      const error = entry
        ? authorizeSessionAgentRun({
            cfg: params.cfg,
            client,
            target: { agentId: params.agentId, canonicalKey: params.sessionKey, entry },
            invitedSession: Boolean(
              params.authority.participationCeiling &&
              isSessionParticipationSourceTarget(params.authority.participationCeiling, {
                agentId: params.agentId,
                canonicalKey: params.sessionKey,
                entry,
              }),
            ),
          })
        : authorizeGatewaySessionCreation({ cfg: params.cfg, client, agentId: params.agentId });
      if (error) {
        throw new ToolAuthorizationError(error.message);
      }
    },
  };
}
