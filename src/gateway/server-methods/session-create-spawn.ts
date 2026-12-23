import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type SessionsCreateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { visibleParentInputProvenance } from "../../agents/subagents/spawn/subagent-capabilities.js";
import { executionIdentitySpawnAdmission } from "../../audit/execution-identity-spawn-admission.js";
import { reportCreatedVisibleWorkSession } from "../../auto-reply/reply/visible-work-sessions.js";
import { resolveControlUiSessionUrl } from "../../config/control-ui-link-base.js";
import type { TranscriptPin } from "../../config/sessions/session-delivery-generation.types.js";
import { resolveSessionLimitSource } from "../../config/sessions/session-entry-provenance.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../../config/sessions/transcript-lease.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { SESSION_CREATE_SOURCE_TOOL } from "../../sessions/input-provenance.js";
import { captureAgentTurnPrincipal } from "../agent-turn/principal.js";
import {
  attachGatewayLocalUserIngress,
  prepareGatewayAgentToolIngress,
} from "../local-user-ingress.js";
import type { createGatewaySession } from "../session-create-service.js";
import type { CreatedGatewaySession } from "../session-create-service.types.js";
import {
  independentCreatorSessionKey,
  type TrustedSessionCreation,
} from "../session-creation-provenance.js";
import { sessionLog } from "./sessions-shared.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

export async function rollBackUnstartedSpawnChild(params: {
  client: GatewayClient | null;
  context: GatewayRequestContext;
  assertCurrent: () => void;
  chat: ChatRef;
  pin: TranscriptPin;
}): Promise<boolean> {
  let lease: TranscriptLease | undefined;
  try {
    lease = await acquireTranscriptLease(params.chat, params.pin);
    const held = lease;
    const { deleteGatewaySession } = await import("./sessions-delete.js");
    const result = await deleteGatewaySession({
      params: {
        key: params.chat.sessionKey,
        agentId: params.chat.agentId,
        deleteTranscript: true,
        emitLifecycleHooks: false,
      },
      client: params.client,
      context: params.context,
      assertCurrent: () => {
        params.assertCurrent();
        held.assertCurrent();
      },
    });
    if (!result.ok) {
      sessionLog.warn(
        `unstarted spawn child ${params.chat.sessionKey} kept: ${result.error.message}`,
      );
      return false;
    }
    return result.result.deleted;
  } catch (error) {
    sessionLog.warn(
      `unstarted spawn child ${params.chat.sessionKey} kept: ${formatErrorMessage(error)}`,
    );
    return false;
  } finally {
    lease?.release();
  }
}

export function prepareSessionCreateOpening(params: {
  client: GatewayClient | null;
  context: Pick<GatewayRequestContext, "validateAgentRuntimeApprovalAuthority">;
  creation: TrustedSessionCreation;
  session: CreatedGatewaySession;
  agentCreated: boolean;
  sourceAccepted: boolean;
  assertCurrent: () => void;
}) {
  const { client, creation, session } = params;
  const toolCaller = client?.internal?.agentToolCaller;
  const runtime = client?.internal?.agentRuntimeIdentity;
  const caller = toolCaller?.assertCurrent
    ? toolCaller
    : runtime && params.context.validateAgentRuntimeApprovalAuthority?.(runtime) === true
      ? {
          agentId: runtime.agentId,
          sessionKey: runtime.sessionKey,
          executionIdentityToken: runtime.executionIdentity,
          assertCurrent: params.assertCurrent,
        }
      : undefined;
  const spawn =
    creation.via === "spawn" &&
    creation.actor?.type === "agent" &&
    caller?.agentId === normalizeAgentId(creation.actor.id) &&
    caller.sessionKey === creation.requesterSessionKey;
  const agentOpening = caller && (params.agentCreated || spawn);
  const principal =
    params.sourceAccepted || agentOpening ? captureAgentTurnPrincipal(client) : client;
  if (!agentOpening || !principal) {
    return { client: principal };
  }
  params.assertCurrent();
  caller.assertCurrent?.();
  const parent = caller.executionIdentityToken;
  const creator = session.entry.creatorSession;
  const depth = resolveSessionLimitSource(session.entry).spawnDepth;
  const spawnAdmission =
    spawn &&
    (creator?.sessionKey ?? session.entry.parentSessionKey) === caller.sessionKey &&
    depth > 0
      ? executionIdentitySpawnAdmission({
          operation: "serialize",
          value: {
            ...(parent?.contextId ? { parentContextId: parent.contextId } : {}),
            ...(parent?.executionId ? { parentExecutionId: parent.executionId } : {}),
            ...(parent?.runId ? { parentRunId: parent.runId } : {}),
            parentAgentId: caller.agentId,
            relation: "sessions_spawn",
            rawRequesterRef: caller.sessionKey,
            rawControllerRef: caller.sessionKey,
            depth,
            localPolicyRefs: [],
            targetPolicyRefs: [],
          },
          extra: [
            ...(!parent?.contextId ? ["lineage.parent-context"] : []),
            ...(!parent?.executionId ? ["lineage.parent-execution"] : []),
            ...(!parent?.runId ? ["lineage.parent-run"] : []),
            "lineage.local-policy",
            "lineage.target-policy",
          ],
        })
      : undefined;
  attachGatewayLocalUserIngress(
    principal,
    prepareGatewayAgentToolIngress({
      agentId: caller.agentId,
      representedProfileId: client?.internal?.operatorRunAuthority?.profileId,
      spawnAdmission,
    }),
  );
  if (params.agentCreated && toolCaller && creation.actor?.type === "human") {
    principal.internal = {
      ...principal.internal,
      agentToolCaller: { ...toolCaller, workerMessageOwner: creation.actor.id },
    };
    return {
      client: principal,
      internalInput: {
        systemInputProvenance: { kind: "external_user" as const },
        suppressCommandInterpretation: true,
      },
    };
  }
  principal.internal = {
    ...principal.internal,
    senderAttribution: { id: "agent:" + caller.agentId },
  };
  return {
    client: principal,
    internalInput: {
      systemInputProvenance: {
        kind: "inter_session" as const,
        sourceSessionKey: creation.requesterSessionKey,
        sourceTool: spawn && !creator ? "sessions_spawn" : SESSION_CREATE_SOURCE_TOOL,
        ...(spawn
          ? visibleParentInputProvenance(caller.sessionKey, session.key, session.entry)
          : {}),
      },
      suppressCommandInterpretation: true,
    },
  };
}

export async function reportCreatedVisibleSpawn(
  cfg: OpenClawConfig,
  creation: TrustedSessionCreation,
  session: CreatedGatewaySession,
  publicRead: boolean,
): Promise<void> {
  const requesterSessionKey =
    session.entry.creatorSession?.sessionKey ?? session.entry.parentSessionKey;
  if (
    creation.via !== "spawn" ||
    creation.requesterSessionKey !== requesterSessionKey ||
    !requesterSessionKey ||
    session.entry.visibility === "draft" ||
    session.entry.incognito
  ) {
    return;
  }
  const url = resolveControlUiSessionUrl(cfg, {
    sessionKey: session.key,
    fallbackAgentId: session.agentId,
  });
  await reportCreatedVisibleWorkSession({
    requesterSessionKey,
    sessionKey: session.key,
    ...(url
      ? {
          visibleSession: {
            url,
            ...(publicRead ? { publicRead: true } : {}),
            ...(session.entry.label ? { label: session.entry.label } : {}),
          },
        }
      : {}),
  });
}

export function validateSessionCreateSpawnRequest(
  creation: TrustedSessionCreation,
  params: Pick<
    SessionsCreateParams,
    "parentSessionKey" | "fork" | "forkFrom" | "incognito" | "visibility"
  >,
) {
  const parent = normalizeOptionalString(params.parentSessionKey);
  const requester =
    creation.via === "spawn" ? normalizeOptionalString(creation.requesterSessionKey) : undefined;
  const creator = independentCreatorSessionKey(creation);
  if (creator && parent) {
    return errorShape(ErrorCodes.INVALID_REQUEST, "an independent session cannot name a parent");
  }
  const source = parent ?? creator;
  if (creation.inheritedToolPolicy && source !== requester) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "spawn parent must match the trusted agent caller",
    );
  }
  if (
    creation.childSessionPublication &&
    (creation.via !== "spawn" ||
      requester !== source ||
      creation.childSessionPublication.requesterSessionKey !== source ||
      params.fork === true ||
      params.forkFrom !== undefined ||
      params.incognito === true ||
      params.visibility === "draft")
  ) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "Public ingress requires a fresh isolated, non-private child.",
    );
  }
  return undefined;
}

export function resolveSessionCreateSpawnContext(params: {
  client: GatewayClient | null;
  creation: TrustedSessionCreation;
  agentId?: string;
  model?: string;
  parentSessionKey?: string;
  fork?: boolean;
  forkFrom?: "last-completed";
  emitCommandHooks?: boolean;
}): Pick<
  Parameters<typeof createGatewaySession>[0],
  "spawnToolPolicy" | "activeParentFork" | "preparedModelSelection" | "preparedPermissionSelection"
> {
  const spawnToolPolicy =
    params.creation.via === "spawn" && params.creation.inheritedToolPolicy
      ? {
          ...params.creation.inheritedToolPolicy,
          ...(params.creation.completionOwnerSessionKey
            ? { completionOwnerSessionKey: params.creation.completionOwnerSessionKey }
            : {}),
        }
      : undefined;
  if (
    params.creation.via !== "spawn" ||
    !params.creation.inheritedToolPolicy ||
    params.creation.actor?.type !== "agent"
  ) {
    if (params.creation.inheritedPermissionMode) {
      throw new Error("Permission inheritance requires a trusted spawn requester.");
    }
    if (params.creation.resolvedModel) {
      throw new Error("Resolved model inheritance requires a trusted spawn requester.");
    }
    return { spawnToolPolicy };
  }
  const toolCaller = params.client?.internal?.agentToolCaller;
  const runtimeIdentity = params.client?.internal?.agentRuntimeIdentity;
  const requester = toolCaller?.assertCurrent
    ? {
        agentId: normalizeAgentId(toolCaller.agentId),
        sessionKey: toolCaller.sessionKey,
        assertCurrent: toolCaller.assertCurrent,
      }
    : runtimeIdentity
      ? {
          agentId: normalizeAgentId(runtimeIdentity.agentId),
          sessionKey: runtimeIdentity.sessionKey,
          assertCurrent: undefined,
        }
      : undefined;
  const requesterSessionKey = normalizeOptionalString(params.creation.requesterSessionKey);
  if (
    !requester ||
    requester.sessionKey !== requesterSessionKey ||
    requesterSessionKey !==
      (params.parentSessionKey ?? independentCreatorSessionKey(params.creation)) ||
    normalizeAgentId(params.creation.actor.id) !== requester.agentId
  ) {
    if (params.creation.inheritedPermissionMode) {
      throw new Error("Permission inheritance requires a current matching spawn requester.");
    }
    if (params.creation.resolvedModel) {
      throw new Error("Resolved model inheritance requires a current same-agent requester.");
    }
    return { spawnToolPolicy };
  }
  const preparedPermissionSelection = params.creation.inheritedPermissionMode
    ? { mode: params.creation.inheritedPermissionMode, assertCurrent: requester.assertCurrent }
    : undefined;
  if (requester.agentId !== params.agentId) {
    if (params.creation.resolvedModel) {
      throw new Error("Resolved model inheritance requires a current same-agent requester.");
    }
    return { spawnToolPolicy, preparedPermissionSelection };
  }
  const resolvedModel = params.creation.resolvedModel;
  if (resolvedModel && params.model !== `${resolvedModel.provider}/${resolvedModel.model}`) {
    throw new Error("Resolved spawn model does not match the requested model.");
  }
  const preparedModelSelection = resolvedModel
    ? { ref: { ...resolvedModel }, assertCurrent: requester.assertCurrent }
    : undefined;
  if (params.fork !== true || params.forkFrom !== undefined || params.emitCommandHooks === true) {
    return { spawnToolPolicy, preparedModelSelection, preparedPermissionSelection };
  }
  return {
    spawnToolPolicy,
    preparedModelSelection,
    preparedPermissionSelection,
    activeParentFork: {
      requesterSessionKey: requester.sessionKey,
      assertCurrent: requester.assertCurrent,
    },
  };
}
