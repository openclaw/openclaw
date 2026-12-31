import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  normalizeInheritedToolAllowlist,
  normalizeInheritedToolDenylist,
} from "../agents/inherited-tool-deny.js";
import { MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE } from "../auto-reply/reply/session-fork.js";
import type { InternalSessionEntry, SessionEntry } from "../config/sessions.js";
import { inheritTelegramPostingLimits } from "../config/sessions/session-entry-lineage.js";
import {
  attributeDelegatedSessionCreator,
  inheritSessionCreationPolicy,
  inheritSessionGitContributorProfileIds,
  inheritSpawnSessionOwner,
  type SessionOwnerAssignment,
} from "../config/sessions/session-entry-provenance.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { inheritSessionSelection } from "../config/sessions/session-entry-selection.js";
import { waitForSessionTranscriptRebuild } from "../config/sessions/session-transcript-projection-recovery.js";
import { isModelSelectionLocked } from "../sessions/model-overrides.js";
import { waitForSessionParticipantRecording } from "../sessions/session-participant-recording.js";
import { readResidentUserProfileId } from "../state/user-profile-list.js";
import type { CreateGatewaySessionParams } from "./session-create-service.types.js";
import { createsIndependentSession } from "./session-creation-provenance.js";
import { resolvePluginSessionOwnershipError } from "./session-plugin-ownership.js";
import { invalidSessionRequest } from "./session-request-error.js";
import { findCanonicalStoreMatch } from "./session-utils-store-selection.js";
import { resolveGatewaySessionStoreTargetInWorker } from "./session-utils-store-worker.js";

type SessionCreation = NonNullable<CreateGatewaySessionParams["creation"]> &
  Pick<SessionEntry, "inheritedGitContributorProfileIds">;

export function isStandaloneSessionCreate(
  params: Pick<CreateGatewaySessionParams, "authorizedPluginId" | "fork">,
  facts: {
    parentSessionKey: string | undefined;
    incognito: boolean;
    targetSessionKey: string;
    mainSessionKey: string;
  },
): boolean {
  return (
    !facts.parentSessionKey &&
    !params.authorizedPluginId &&
    !facts.incognito &&
    params.fork !== true &&
    facts.targetSessionKey !== facts.mainSessionKey
  );
}

export function inheritSessionCreateParentFields(params: {
  parent: SessionEntry | undefined;
  newExplicitChild: boolean;
  newStandaloneRoot: boolean;
  newChatRoot: boolean;
  selectedModel?: string;
  overrides: Pick<
    CreateGatewaySessionParams,
    | "catalogTarget"
    | "model"
    | "contextWindow"
    | "thinkingLevel"
    | "toolOverrides"
    | "fastMode"
    | "communication"
    | "cyberAccessProgram"
  >;
}): Partial<InternalSessionEntry> {
  const { parent, overrides } = params;
  const inherited =
    overrides.catalogTarget?.model.trim() || overrides.model?.trim()
      ? {}
      : inheritSessionSelection(parent);
  if (normalizeOptionalString(overrides.contextWindow)) {
    delete inherited.contextWindow;
  }
  if (normalizeOptionalString(overrides.thinkingLevel)) {
    delete inherited.thinkingLevel;
  }
  if (overrides.toolOverrides !== undefined) {
    delete inherited.toolOverrides;
  }
  if (overrides.cyberAccessProgram !== undefined) {
    delete inherited.cyberAccessProgram;
  }
  if (overrides.fastMode !== undefined) {
    delete inherited.fastMode;
  }
  if (params.newExplicitChild && overrides.communication === undefined && parent?.communication) {
    inherited.communication = { ...parent.communication };
  }
  if (params.newStandaloneRoot && !params.selectedModel) {
    inherited.modelOverrideSource = "default";
  }
  if (params.newChatRoot) {
    inherited.chatType = "direct";
  }
  return inherited;
}

export async function prepareSessionCreateParent(input: {
  params: Pick<
    CreateGatewaySessionParams,
    "cfg" | "creation" | "fork" | "authorizedPluginId" | "interruptSignal"
  >;
  key: string;
  agentId?: string;
  assertCurrent?: () => void;
}) {
  const target = await resolveGatewaySessionStoreTargetInWorker({
    cfg: input.params.cfg,
    key: input.key,
    ...(input.agentId ? { agentId: input.agentId } : {}),
    assertActive: input.assertCurrent,
    projection: "full",
  });
  let entry = findCanonicalStoreMatch(target.store, target.storeKeys)?.entry;
  if (input.params.creation?.via === "spawn") {
    await waitForSessionParticipantRecording({
      agentId: target.agentId,
      sessionKey: target.canonicalKey,
      storePath: target.storePath,
    });
    input.assertCurrent?.();
    entry = await readSessionEntryReadOnlyInWorker({
      agentId: target.agentId,
      storePath: target.storePath,
      sessionKey: target.canonicalKey,
    });
    input.assertCurrent?.();
  }
  const refuseParent = (candidate: typeof entry) => {
    if (!candidate?.sessionId) {
      return invalidSessionRequest(`unknown parent session: ${input.key}`);
    }
    const ownershipError = resolvePluginSessionOwnershipError({
      action: input.params.fork === true ? "fork" : "link",
      entry: candidate,
      key: target.canonicalKey,
      pluginOwnerId: input.params.authorizedPluginId,
    });
    if (ownershipError) {
      return { ok: false as const, error: ownershipError };
    }
    return isModelSelectionLocked(candidate)
      ? invalidSessionRequest(MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE)
      : undefined;
  };
  const refused = refuseParent(entry);
  if (refused || !entry?.sessionId) {
    return refused ?? invalidSessionRequest(`unknown parent session: ${input.key}`);
  }
  if (
    input.params.fork === true &&
    input.params.creation?.surface === "side-chat" &&
    (await waitForSessionTranscriptRebuild(
      {
        agentId: target.agentId,
        storePath: target.storePath,
        sessionKey: target.canonicalKey,
        sessionId: entry.sessionId,
      },
      () => input.assertCurrent?.(),
      input.params.interruptSignal,
    ))
  ) {
    entry = await readSessionEntryReadOnlyInWorker({
      agentId: target.agentId,
      storePath: target.storePath,
      sessionKey: target.canonicalKey,
    });
    input.assertCurrent?.();
    const refusedAfterWait = refuseParent(entry);
    if (refusedAfterWait || !entry?.sessionId) {
      return refusedAfterWait ?? invalidSessionRequest(`unknown parent session: ${input.key}`);
    }
  }
  return { ok: true as const, entry, canonicalKey: target.canonicalKey, target };
}

function resolveResidentProfileId(profileId: string): string | undefined {
  try {
    return readResidentUserProfileId(profileId);
  } catch {
    return undefined;
  }
}

export function resolveSessionCreateInheritance(params: {
  request: Pick<CreateGatewaySessionParams, "cfg" | "creation">;
  parent: {
    entry: SessionEntry | undefined;
    target: { agentId: string; canonicalKey: string } | undefined;
  };
}): {
  creation: SessionCreation | undefined;
  ownerAssignment?: SessionOwnerAssignment;
} {
  if (params.request.creation?.via !== "spawn") {
    return { creation: params.request.creation };
  }
  const initiator = params.request.creation.actor?.delegatedBy;
  const ownerAssignment = inheritSpawnSessionOwner(
    params.parent.entry,
    params.request.creation.actor,
    initiator
      ? initiator.type === "human"
        ? initiator.id
        : undefined
      : params.request.creation.requesterProfileId,
    Date.now(),
    resolveResidentProfileId,
  );
  const policy = inheritSessionCreationPolicy(params.parent.entry, params.request.creation.actor);
  return {
    creation: {
      ...params.request.creation,
      ...policy,
      actor: attributeDelegatedSessionCreator(
        policy.actor,
        params.request.creation.actor?.delegatedBy?.type === "human"
          ? params.request.creation.actor.delegatedBy.id
          : undefined,
        params.request.creation.actor?.type === "agent"
          ? params.request.creation.actor.id
          : undefined,
      ),
      inheritedGitContributorProfileIds: params.parent.target
        ? inheritSessionGitContributorProfileIds(params.parent.entry, {
            config: params.request.cfg,
            agentId: params.parent.target.agentId,
            sessionKey: params.parent.target.canonicalKey,
            requesterProfileId: params.request.creation.gitContributorProfileId,
          })
        : [],
    },
    ...(ownerAssignment ? { ownerAssignment } : {}),
  };
}

export function resolveSpawnPolicy(
  params: Pick<
    CreateGatewaySessionParams,
    "creation" | "spawnToolPolicy" | "preparedPermissionSelection"
  >,
  parentSessionKey: string | undefined,
  parent: SessionEntry | undefined,
): Partial<SessionEntry> | undefined {
  if (!params.spawnToolPolicy || !parentSessionKey) {
    return undefined;
  }
  const completionOwnerSessionKey = normalizeOptionalString(
    params.spawnToolPolicy.completionOwnerSessionKey,
  );
  const allow = normalizeInheritedToolAllowlist(params.spawnToolPolicy.allow);
  const deny = normalizeInheritedToolDenylist(params.spawnToolPolicy.deny);
  const telegramPostingRestrictions = inheritTelegramPostingLimits(parent, params.spawnToolPolicy);
  return {
    ...(createsIndependentSession(params.creation) ? {} : { spawnedBy: parentSessionKey }),
    ...(completionOwnerSessionKey ? { completionOwnerSessionKey } : {}),
    inheritedToolPolicyVersion: 1,
    ...(telegramPostingRestrictions?.length
      ? { inheritedTelegramPostingRestrictions: telegramPostingRestrictions }
      : {}),
    ...(params.spawnToolPolicy.delegatedToolPolicy
      ? { delegatedToolPolicy: params.spawnToolPolicy.delegatedToolPolicy }
      : {}),
    ...(params.preparedPermissionSelection
      ? { permissionMode: params.preparedPermissionSelection.mode }
      : {}),
    ...(allow.length > 0 ? { inheritedToolAllow: allow } : {}),
    ...(deny.length > 0 ? { inheritedToolDeny: deny } : {}),
  };
}
