import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  GatewayErrorDetailCodes,
  missingScopeErrorShape,
  type SessionsPatchManyParams,
  type SessionsPatchParams,
  validateSessionsAssignOwnerParams,
  validateSessionsSetInvolvementParams,
  validateSessionsPatchManyParams,
  validateSessionsPatchParams,
  validateSessionsPluginPatchParams,
  validateSessionsResetParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { readAcpSessionMetaForEntries } from "../../acp/runtime/session-meta-readonly.js";
import { updateSessionProfileInvolvementAsync } from "../../config/sessions/session-accessor.js";
import { assignSessionOwnerInWorker } from "../../config/sessions/session-metadata-write.async.js";
import { patchPluginSessionExtension } from "../../plugins/host-hook-state.js";
import { isPluginJsonValue } from "../../plugins/host-hooks.js";
import {
  captureSessionTarget,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import { resolveCurrentUserProfileDisplay } from "../current-user-profile-display.js";
import { operatorSessionCap } from "../operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { ADMIN_SCOPE } from "../operator-scopes.js";
import { resolveOperatorSessionCreation } from "../session-creation-provenance.js";
import { prepareSessionFastModePresentation } from "../session-fast-mode-presentation.js";
import {
  projectAssignableSessionOwner,
  projectSessionActor,
} from "../session-identity-projection.js";
import { loadSessionLifecycleRuntime } from "../session-lifecycle-runtime-loader.js";
import { sessionMutationForbiddenError } from "../session-mutation-authorization-error.js";
import { usesLegacySessionPins } from "../session-pin-compatibility.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { prepareSessionRowSharing, withReadySessionRows } from "../session-row-prepared-read.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { prepareSessionMutationFacts } from "../session-sharing-preparation.js";
import {
  authorizeIncognitoSessionTarget,
  createSessionListEntryFilter,
  SessionMutationAuthorizationChangedError,
} from "../session-sharing.js";
import { resolveStoredSessionKeyForAgentStore } from "../session-store-key.js";
import type { SessionActorProfileIdentity } from "../session-utils-contracts.js";
import { projectSessionPatchResult } from "../session-utils-model.js";
import { gatewayClientSessionCreator } from "./gateway-client-identity.js";
import { isSyntheticGatewayCaller } from "./gateway-personal-caller.js";
import { respondError } from "./response.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { SessionPatchTargetIdentity } from "./session-unread-ack.js";
import { admitArchiveUndo } from "./sessions-patch-archive-undo.js";
import { startSessionPatchDiagnostics } from "./sessions-patch-diagnostics.js";
import { executeSessionPatchMutations } from "./sessions-patch-engine.js";
import { createCommitGuard } from "./sessions-patch-errors.js";
import { patchPersonalSessionPins } from "./sessions-patch-personal-pins.js";
import { projectSessionPatchManyResult } from "./sessions-patch-response.js";
import { getDeferredSelfSnoozeChat } from "./sessions-patch-self-snooze.js";
import { requireSessionKey } from "./sessions-shared.js";
import { sharingExpectedEntry } from "./sessions-sharing-authority.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

function filterSidebarParent(
  entry: { $sidebarParentKey?: string; $reportsToParent?: string },
  agentId: string,
  { context, client }: Pick<GatewayRequestHandlerOptions, "context" | "client">,
) {
  const parentKey = entry.$sidebarParentKey;
  delete entry.$reportsToParent;
  if (parentKey) {
    const projection = getSessionRowProjection(context);
    const parent = projection?.sharingTargetState({ key: parentKey, agentId });
    const readable =
      projection &&
      parent?.status === "ready" &&
      parent.target.canonicalKey === parentKey &&
      prepareSessionRowSharing(projection.getPolicyConfig(), client).canReadTarget(parent.target);
    if (!readable) {
      delete entry.$sidebarParentKey;
    }
  }
}

function createSessionPatchHandler(
  method: "sessions.patch" | "sessions.patchMany",
): GatewayRequestHandlers[string] {
  return async (options) => {
    const {
      params,
      respond,
      context,
      client,
      sessionMutationAuthorization,
      hasCurrentClientAuthority,
      signal,
    } = options;
    const requestAuthority = readGatewayRequestMutationAuthority(options);
    const diagnostics = startSessionPatchDiagnostics(method);
    let archivedSessionsCommitted = false;
    let preparingOperator: ReturnType<typeof prepareGatewayOperatorRunAuthority> | undefined;
    try {
      let request:
        | { many: true; params: SessionsPatchManyParams }
        | { many: false; params: SessionsPatchParams };
      if (method === "sessions.patchMany") {
        if (!assertValidParams(params, validateSessionsPatchManyParams, method, respond)) {
          return;
        }
        request = { many: true, params };
      } else {
        if (!assertValidParams(params, validateSessionsPatchParams, method, respond)) {
          return;
        }
        request = { many: false, params };
      }
      const inputPatch = request.many ? request.params.patch : request.params;
      diagnostics.describeRequest(request.many ? request.params.targets.length : 1, inputPatch);
      const scopes = client?.connect.scopes ?? [];
      if (
        (inputPatch.permissionMode === "full" ||
          inputPatch.sandboxMode !== undefined ||
          inputPatch.nativeRuntimeConsent !== undefined) &&
        client !== null &&
        !scopes.includes(ADMIN_SCOPE)
      ) {
        respond(
          false,
          undefined,
          missingScopeErrorShape({ missingScope: ADMIN_SCOPE, requiredScopes: [ADMIN_SCOPE] }),
        );
        return;
      }
      let targets: SessionPatchTargetIdentity[];
      let patch: Parameters<typeof executeSessionPatchMutations>[0]["patch"];
      if (request.many) {
        targets = structuredClone(request.params.targets);
        patch = structuredClone(request.params.patch);
      } else {
        const key = requireSessionKey(request.params.key, respond);
        if (!key) {
          return;
        }
        const singlePatch = structuredClone({ ...request.params, key });
        patch = singlePatch;
        targets = [singlePatch];
      }
      const archive = admitArchiveUndo(options, patch, targets);
      if (!archive.ok) {
        respond(false, undefined, archive.error);
        return;
      }
      if (archive.caller) {
        delete patch.requestArchiveUndo;
        delete patch.archiveUndoToken;
      }
      if (patch.pinned !== undefined && !usesLegacySessionPins(client)) {
        return await patchPersonalSessionPins(options, targets, patch, request.many);
      }
      const assertCurrent = () => {
        requestAuthority.assertCurrent();
        if (!request.many) {
          sessionMutationAuthorization?.assertCurrent();
        }
      };
      if (
        patch.model !== undefined ||
        patch.agentRuntime !== undefined ||
        patch.cyberAccessProgram !== undefined
      ) {
        preparingOperator = prepareGatewayOperatorRunAuthority({
          client,
          context,
          hasCurrentClientAuthority,
          invocationAuthority: { assertCurrent, signal },
        });
        void preparingOperator.catch(() => {});
      }
      let responseBaseline: string | undefined;
      const executed = await executeSessionPatchMutations({
        client,
        context,
        signal,
        diagnostics,
        archiveUndo: archive.caller,
        participationOnly: sessionMutationAuthorization?.participationCeiling !== undefined,
        deferredSelfSnooze: request.many ? undefined : getDeferredSelfSnoozeChat(request.params),
        operatorAuthority: preparingOperator,
        followSharingRegistration: sessionMutationAuthorization?.followRegistration,
        readSessionSharing: sessionMutationAuthorization?.readTargetSharing,
        onResponseBaseline: request.many
          ? undefined
          : (json) => {
              responseBaseline = json;
            },
        onLabelCommitted: request.many ? undefined : options.onSessionLabelCommitted,
        onCreatedSessionCommitted: request.many
          ? undefined
          : sessionMutationAuthorization?.recordCreatedSession,
        patch,
        targets: targets.map((target) => ({
          ...target,
          commitGuard: createCommitGuard(target.key.trim(), () => {
            assertCurrent();
            if (archive.caller?.token) {
              archive.caller.assertCurrent();
            }
            if (request.many) {
              sessionMutationAuthorization?.assertTargetCurrent({
                sessionKey: target.key.trim(),
                ...(target.agentId ? { agentId: target.agentId } : {}),
              });
            }
          }),
        })),
      });
      if (!executed.ok) {
        respond(false, undefined, executed.error);
        return;
      }
      archivedSessionsCommitted = executed.archivedSessionsCommitted;
      if (request.many) {
        options.onSessionLabelCommitted?.();
        if (archive.caller) {
          assertCurrent();
          archive.caller.assertCurrent();
        }
        diagnostics?.scope("response");
        respond(
          true,
          {
            ...projectSessionPatchManyResult(targets, executed.outcomes),
            ...(executed.automationPause ? { automationPause: executed.automationPause } : {}),
          },
          undefined,
        );
        return;
      }
      const outcome = executed.outcomes[0]!;
      if (!outcome.ok) {
        const conflict = outcome.archivedLabelConflict;
        const projection = conflict && getSessionRowProjection(context);
        if (conflict && projection) {
          const { targetAgentId: agentId, storePath } = executed.preparedByIndex[0]!;
          const queries = conflict.keys.map((key) => ({ key, agentId, storePath }));
          const ready = await withReadySessionRows(
            projection,
            () => queries,
            () => true,
            { metadataOnly: true },
          ).catch(() => false);
          if (
            ready &&
            !signal?.aborted &&
            !client?.invalidated &&
            !client?.connectionSignal?.aborted &&
            getSessionRowProjection(context) === projection
          ) {
            const sharing = prepareSessionRowSharing(projection.getPolicyConfig(), client);
            if (
              queries.some((query) => {
                const current = projection.sharingTargetState(query);
                return (
                  current.status === "ready" &&
                  current.target.canonicalKey === query.key &&
                  !current.target.entry.incognito &&
                  current.target.entry.archivedAt !== undefined &&
                  current.target.entry.label === conflict.label &&
                  sharing.canReadTarget(current.target)
                );
              })
            ) {
              respond(false, undefined, {
                ...outcome.error,
                details: { code: GatewayErrorDetailCodes.ARCHIVED_SESSION_LABEL_IN_USE },
              });
              return;
            }
          }
        }
        respond(false, undefined, outcome.error);
        return;
      }
      const prepared = executed.preparedByIndex[0]!;
      diagnostics?.scope("response");
      const { targetAgentId: agentId, canonicalKey: sessionKey } = prepared;
      const catalog = await executed.catalogs.available(agentId);
      const [acpMeta] = await readAcpSessionMetaForEntries({
        cfg: executed.cfg,
        entries: [{ agentId, sessionKey, entry: outcome.entry }],
      });
      assertCurrent();
      archive.caller?.assertCurrent();
      const result = projectSessionPatchResult({
        ...prepared,
        operatorPolicy: executed.operatorPolicy,
        cfg: executed.cfg,
        preparedAcpMeta: acpMeta ?? null,
        entry: {
          ...outcome.entry,
          fastMode: prepareSessionFastModePresentation(client)(outcome.entry.fastMode),
        },
        modelCatalog: catalog?.entries,
        modelCatalogRouteVariants: catalog?.routeVariants,
      });
      const baseline = responseBaseline;
      if (baseline) {
        Object.defineProperty(result.entry, "sessionDiffBaseline", {
          configurable: true,
          enumerable: true,
          get() {
            const value: unknown = JSON.parse(baseline);
            Object.defineProperty(this, "sessionDiffBaseline", {
              configurable: true,
              enumerable: true,
              writable: true,
              value,
            });
            return value;
          },
        });
      }
      filterSidebarParent(result.entry, agentId, { context, client });
      if (!usesLegacySessionPins(client)) {
        delete result.entry.pinnedAt;
      }
      respond(
        true,
        {
          ...result,
          ...(outcome.applied && prepared.fullPatch.permissionMode !== undefined
            ? { permissionModeAppliedToRun: Boolean(prepared.permissionChange) }
            : {}),
          ...(outcome.archiveUndoToken ? { archiveUndoToken: outcome.archiveUndoToken } : {}),
          ...(executed.automationPause ? { automationPause: executed.automationPause } : {}),
        },
        undefined,
      );
    } finally {
      try {
        if (preparingOperator) {
          const capturedOperator = await preparingOperator.catch(() => undefined);
          capturedOperator?.release();
        }
      } finally {
        diagnostics?.finish();
        if (archivedSessionsCommitted) {
          const { notifyGatewayWorktreeArchive } = await import("../worktree-maintenance.js");
          notifyGatewayWorktreeArchive(context.getRuntimeConfig);
        }
      }
    }
  };
}

export const sessionMutationHandlers: GatewayRequestHandlers = {
  "sessions.patchMany": createSessionPatchHandler("sessions.patchMany"),
  "sessions.patch": createSessionPatchHandler("sessions.patch"),
  "sessions.setInvolvement": defineValidatedGatewayHandler(
    "sessions.setInvolvement",
    validateSessionsSetInvolvementParams,
    async ({ params, respond, context, client }) => {
      const profileId = client?.authenticatedUserProfile?.profileId;
      const profile = profileId && resolveCurrentUserProfileDisplay(profileId);
      if (
        !client ||
        client.invalidated ||
        client.connectionSignal?.aborted ||
        isSyntheticGatewayCaller(client) ||
        !profile ||
        profile.kind !== "resolved"
      ) {
        respondError(
          respond,
          ErrorCodes.FORBIDDEN,
          "Personal session visibility requires a signed-in profile.",
        );
        return;
      }
      const cfg = context.getRuntimeConfig();
      const requestedAgent = resolveRequestedSessionAgentId(cfg, params.key, params.agentId);
      if (!requestedAgent.ok) {
        respond(false, undefined, requestedAgent.error);
        return;
      }
      const facts = await prepareSessionMutationFacts({
        cfg,
        sessionKey: params.key,
        agentId: requestedAgent.agentId,
        allowMissing: true,
      });
      try {
        const { target, membership } = facts.readCurrent(context.getRuntimeConfig());
        if (
          !target ||
          target.entry.sessionId !== params.expectedSessionId ||
          target.entry.incognito ||
          authorizeIncognitoSessionTarget({ client, sessionKey: params.key, target }) ||
          createSessionListEntryFilter({ client, cfg, membership })?.(
            target.storeKey,
            target.entry,
          ) === false
        ) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "Session is unavailable or changed. Refresh the session list.",
          );
          return;
        }
        const updated = await updateSessionProfileInvolvementAsync(
          { agentId: target.agentId, sessionKey: target.storeKey, storePath: target.storePath },
          {
            expectedSessionId: params.expectedSessionId,
            expectedEntry: target.entry,
            profileIds: [profile.profileId],
            change: { kind: "visibility", hidden: params.hidden },
            assertCurrent: () => {
              const currentCfg = context.getRuntimeConfig();
              const { target: current, membership: currentMembership } =
                facts.readCurrent(currentCfg);
              const currentProfile = client.authenticatedUserProfile?.profileId;
              if (
                client.invalidated ||
                client.connectionSignal?.aborted ||
                currentProfile !== profileId ||
                !current ||
                current.entry.sessionId !== params.expectedSessionId ||
                current.entry.incognito ||
                createSessionListEntryFilter({
                  client,
                  cfg: currentCfg,
                  membership: currentMembership,
                })?.(current.storeKey, current.entry) === false
              ) {
                throw sessionMutationForbiddenError(
                  "Session access changed. Refresh the session list.",
                );
              }
            },
          },
        );
        if (!updated) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "Session changed. Refresh the session list.",
          );
          return;
        }
        respond(
          true,
          { ok: true, key: target.canonicalKey, hiddenFromInvolvingMe: params.hidden },
          undefined,
        );
      } finally {
        facts.release();
      }
    },
  ),
  "sessions.assignOwner": defineValidatedGatewayHandler(
    "sessions.assignOwner",
    validateSessionsAssignOwnerParams,
    async ({ params, respond, context, client, signal, sessionMutationAuthorization }) => {
      const key = requireSessionKey(params.key, respond);
      if (!key) {
        return;
      }
      const respondUnknownSession = () => {
        respondError(respond, ErrorCodes.INVALID_REQUEST, `unknown session: ${key}`);
      };
      const runtimeAgentId = normalizeOptionalString(
        client?.internal?.agentRuntimeIdentity?.agentId,
      );
      const agentToolCallerId =
        client?.internal?.syntheticClient === true
          ? normalizeOptionalString(client.internal.agentToolCaller?.agentId)
          : undefined;
      const trustedAgentId = runtimeAgentId ?? agentToolCallerId;
      const humanActor = gatewayClientSessionCreator(client);
      const assignedBy = trustedAgentId
        ? ({ type: "agent", id: trustedAgentId } as const)
        : humanActor
          ? ({ type: "human", id: humanActor.id } as const)
          : null;
      if (!assignedBy) {
        respondError(
          respond,
          ErrorCodes.FORBIDDEN,
          "sessions.assignOwner requires an identified caller",
        );
        return;
      }
      const cfg = context.getRuntimeConfig();
      const requestedAgent = resolveRequestedSessionAgentId(cfg, key, params.agentId);
      if (!requestedAgent.ok) {
        respond(false, undefined, requestedAgent.error);
        return;
      }
      const facts = await prepareSessionMutationFacts({
        cfg,
        sessionKey: key,
        agentId: requestedAgent.agentId,
        allowMissing: true,
      });
      try {
        const target = facts.readCurrent(context.getRuntimeConfig()).target;
        if (!target) {
          respondUnknownSession();
          return;
        }
        const authorizeView = (
          candidate: NonNullable<typeof target>,
          currentCfg = context.getCommittedRuntimeConfig?.() ?? context.getRuntimeConfig(),
        ) =>
          authorizeIncognitoSessionTarget({ client, sessionKey: key, target: candidate }) ??
          (createSessionListEntryFilter({
            client,
            cfg: currentCfg,
            membership: facts.readCurrent(currentCfg).membership,
          })?.(candidate.storeKey, candidate.entry) === false
            ? errorShape(ErrorCodes.FORBIDDEN, "session is not visible to this connection")
            : null);
        const visibilityError = authorizeView(target);
        if (visibilityError) {
          respond(false, undefined, visibilityError);
          return;
        }
        const ownerIdentityById = new Map<string, SessionActorProfileIdentity | undefined>();
        const projectedOwner = projectAssignableSessionOwner(params.owner, ownerIdentityById, cfg);
        if (!projectedOwner) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            `unknown session owner "${params.owner.id}". ${
              params.owner.type === "human"
                ? "Human owners require a Gateway profile ID, not a channel sender ID. Select a registered person or use Assign to me in the OpenClaw app."
                : "Agent owners must name a configured agent."
            }`,
          );
          return;
        }
        const owner = { type: projectedOwner.type, id: projectedOwner.id };
        const expectedSessionId = target.entry.sessionId;
        const assertCurrent = () => {
          signal?.throwIfAborted();
          sessionMutationAuthorization?.assertCurrent();
          const currentCfg = context.getRuntimeConfig();
          const current = facts.readCurrent(currentCfg).target;
          ownerIdentityById.clear();
          const currentOwner = projectAssignableSessionOwner(
            params.owner,
            ownerIdentityById,
            currentCfg,
          );
          const currentError = current
            ? authorizeView(current, context.getCommittedRuntimeConfig?.() ?? currentCfg)
            : null;
          if (
            !current ||
            current.agentId !== target.agentId ||
            current.canonicalKey !== target.canonicalKey ||
            current.storeKey !== target.storeKey ||
            current.storePath !== target.storePath ||
            current.entry.sessionId !== expectedSessionId ||
            currentOwner?.id !== owner.id ||
            currentOwner.type !== owner.type ||
            currentError
          ) {
            throw new SessionMutationAuthorizationChangedError(
              currentError ??
                errorShape(
                  ErrorCodes.INVALID_REQUEST,
                  "session changed before sessions.assignOwner; retry the request",
                ),
            );
          }
        };
        const assignment = await runSessionMutation({
          diagnosticLabel: "assign-owner",
          target: captureSessionTarget({
            storeScope: target.storePath,
            sessionKey: target.canonicalKey,
            aliases: [target.storeKey],
            incarnation: expectedSessionId,
            agentId: target.agentId,
          }),
          requiredSessionId: expectedSessionId,
          policy: "allow-live",
          signal,
          run: () =>
            assignSessionOwnerInWorker(
              { agentId: target.agentId, sessionKey: target.storeKey, storePath: target.storePath },
              {
                owner,
                assignedBy,
                ...(target.entry.owner?.actor.type === owner.type &&
                target.entry.owner.actor.id === owner.id
                  ? { assignedAt: target.entry.owner.assignedAt }
                  : {}),
                expectedSessionId,
                expectedEntry: {
                  ...sharingExpectedEntry(target),
                  lifecycleRevision: target.entry.lifecycleRevision,
                },
              },
              assertCurrent,
            ),
        });
        const projectedActor = assignment
          ? projectAssignableSessionOwner(assignment.actor, ownerIdentityById, cfg)
          : null;
        const projectedAssignedBy = assignment?.assignedBy
          ? projectSessionActor(assignment.assignedBy, new Map(), cfg)
          : undefined;
        const projected =
          assignment && projectedActor
            ? {
                actor: projectedActor,
                ...(projectedAssignedBy ? { assignedBy: projectedAssignedBy } : {}),
                ...(assignment.assignedAt !== undefined
                  ? { assignedAt: assignment.assignedAt }
                  : {}),
              }
            : undefined;
        if (!projected) {
          respondUnknownSession();
          return;
        }
        respond(true, { ok: true, key: target.canonicalKey, owner: projected }, undefined);
        emitSessionsChanged(context, {
          sessionKey: target.canonicalKey,
          agentId: target.agentId,
          reason: "owner",
        });
      } finally {
        facts.release();
      }
    },
  ),
  "sessions.pluginPatch": defineValidatedGatewayHandler(
    "sessions.pluginPatch",
    validateSessionsPluginPatchParams,
    async ({ params, respond, context, client, sessionMutationAuthorization }) => {
      const key = requireSessionKey(params.key, respond);
      if (!key) {
        return;
      }
      if (!client?.connect.scopes?.includes(ADMIN_SCOPE)) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          `sessions.pluginPatch requires gateway scope: ${ADMIN_SCOPE}`,
        );
        return;
      }
      const pluginId = normalizeOptionalString(params.pluginId);
      const namespace = normalizeOptionalString(params.namespace);
      if (!pluginId || !namespace) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "pluginId and namespace are required");
        return;
      }
      if (params.unset === true && params.value !== undefined) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "sessions.pluginPatch cannot specify both unset and value",
        );
        return;
      }
      if (params.value !== undefined && !isPluginJsonValue(params.value)) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "sessions.pluginPatch value must be JSON-compatible",
        );
        return;
      }
      const requestedAgent = resolveRequestedSessionAgentId(
        context.getRuntimeConfig(),
        key,
        params.agentId,
      );
      if (!requestedAgent.ok) {
        respond(false, undefined, requestedAgent.error);
        return;
      }
      const canonicalKey = resolveStoredSessionKeyForAgentStore({
        cfg: context.getRuntimeConfig(),
        agentId: requestedAgent.agentId,
        sessionKey: key,
      });
      const patched = await patchPluginSessionExtension({
        cfg: context.getRuntimeConfig(),
        sessionKey: canonicalKey,
        agentId: requestedAgent.agentId,
        pluginId,
        namespace,
        value: params.value,
        unset: params.unset === true,
        assertCurrent: sessionMutationAuthorization?.assertCurrent,
      });
      if (!patched.ok) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, patched.error);
        return;
      }
      respond(true, { ok: true, key: patched.key, value: patched.value }, undefined);
      emitSessionsChanged(context, {
        sessionKey: patched.key,
        agentId: requestedAgent.agentId,
        reason: "plugin-patch",
      });
    },
  ),
  "sessions.reset": async ({
    params,
    respond,
    context,
    client,
    sessionMutationAuthorization,
    hasCurrentClientAuthority,
    signal,
  }) => {
    if (!assertValidParams(params, validateSessionsResetParams, "sessions.reset", respond)) {
      return;
    }
    const key = requireSessionKey(params.key, respond);
    if (!key) {
      return;
    }

    const reason = params.reason === "new" ? "new" : "reset";
    const { performGatewaySessionReset } = await loadSessionLifecycleRuntime();
    const captured = await prepareGatewayOperatorRunAuthority({
      client,
      context,
      hasCurrentClientAuthority,
      invocationAuthority: {
        assertCurrent: () => sessionMutationAuthorization?.assertCurrent(),
        signal,
      },
    });
    try {
      const result = await performGatewaySessionReset({
        operatorAuthority: captured?.authority,
        readSessionSharing: sessionMutationAuthorization?.readTargetSharing,
        getCurrentSessionAccessCap: () => operatorSessionCap(client, context.getRuntimeConfig()),
        key,
        ...(params.agentId ? { agentId: params.agentId } : {}),
        reason,
        commandSource: "gateway:sessions.reset",
        creation: resolveOperatorSessionCreation(client),
        ...(client?.authenticatedUserProfile
          ? { requestingOperatorProfileId: client.authenticatedUserProfile.profileId }
          : {}),
        ...(client?.internal?.operatorRoleActor
          ? { operatorRoleActor: client.internal.operatorRoleActor }
          : {}),
        authorizedPluginId: normalizeOptionalString(client?.internal?.pluginRuntimeOwnerId),
        armSessionDiffBaselineCapture: true,
        workerPlacementContext: context,
        assertAuthorizedInstance: sessionMutationAuthorization?.assertCurrent,
        expectedSessionId: params.expectedSessionId,
      });
      if (!result.ok) {
        respond(false, undefined, result.error);
        return;
      }
      const deleted = "incognitoDeleted" in result;
      if (!deleted) {
        filterSidebarParent(result.entry, result.agentId, { context, client });
      }
      respond(
        true,
        {
          ok: true,
          key: result.key,
          ...(deleted
            ? {
                deleted: true,
                ...(result.worktreePreserved
                  ? { worktreePreserved: result.worktreePreserved }
                  : {}),
              }
            : {
                entry: {
                  ...result.entry,
                  fastMode: prepareSessionFastModePresentation(client)(result.entry.fastMode),
                },
                resolved: result.resolved,
              }),
        },
        undefined,
      );
      emitSessionsChanged(context, {
        sessionKey: result.key,
        agentId: result.agentId,
        ...(deleted ? { sessionId: result.deletedSessionId } : {}),
        reason: deleted ? "delete" : reason,
      });
    } finally {
      captured?.release();
    }
  },
};
