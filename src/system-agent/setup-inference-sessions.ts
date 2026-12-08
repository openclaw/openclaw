import { isDeepStrictEqual } from "node:util";
import { resolveNativeModelPrimary } from "../agents/agent-scope-config.js";
import { resolveCommandAuthProfileSelection } from "../agents/command/attempt-auth-selection.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
import { resolveChannelModelOverride } from "../channels/model-overrides.js";
import { isInternalSessionEffectsKey } from "../config/sessions/internal-session-key.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { readSessionEntrySummariesInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { selectSessionModelOverride } from "../config/sessions/session-entry-selection.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { sessionDeliveryChannel, sessionDeliveryOrigin } from "../utils/delivery-context.read.js";

function selectionSnapshot(entry: SessionEntry) {
  return {
    ...selectSessionModelOverride(entry),
    modelOverrideFallbackOriginProvider: entry.modelOverrideFallbackOriginProvider,
    modelOverrideFallbackOriginModel: entry.modelOverrideFallbackOriginModel,
    authProfileOverride: entry.authProfileOverride,
    authProfileOverrideSource: entry.authProfileOverrideSource,
    authProfileOverrideCompactionCount: entry.authProfileOverrideCompactionCount,
  };
}

function followsDefault(entry: SessionEntry): boolean {
  return (
    !entry.modelSelectionLocked &&
    (entry.modelOverrideSource === "default" ||
      (!entry.modelOverride &&
        !entry.providerOverride &&
        !entry.parentSessionKey &&
        !entry.spawnedBy))
  );
}

export async function preserveSetupInferenceSessions(params: {
  config: OpenClawConfig;
  agentId: string;
  assertCurrent: () => void;
  captureUndo: (undo: () => Promise<void>) => void;
}): Promise<void> {
  const { config, agentId } = params;
  const model = resolveDefaultModelForAgent({ cfg: config, agentId });
  if (!model) {
    return;
  }
  const canPreserve = (entry: SessionEntry) => {
    if (followsDefault(entry)) {
      return true;
    }
    if (entry.modelSelectionLocked || entry.modelOverrideSource !== "user") {
      return false;
    }
    const selected = resolveSessionModelRef(config, entry, agentId);
    return selected?.provider === model.provider && selected.model === model.model;
  };
  const configuredAuthProfileId = splitTrailingAuthProfile(
    resolveNativeModelPrimary(config, agentId) ?? "",
  ).profile;
  const storePath = resolveSessionStorePathCore(config.session?.store, { agentId });
  const entries = await readSessionEntrySummariesInWorker({ agentId, storePath });
  params.assertCurrent();
  const changes: {
    sessionKey: string;
    sessionId: string;
    before: ReturnType<typeof selectionSnapshot>;
    after: ReturnType<typeof selectionSnapshot>;
  }[] = [];
  params.captureUndo(async () => {
    for (const change of changes.toReversed()) {
      await patchSessionEntryCore(
        { agentId, storePath, sessionKey: change.sessionKey },
        (current) =>
          current.sessionId === change.sessionId &&
          !current.modelSelectionLocked &&
          isDeepStrictEqual(selectionSnapshot(current), change.after)
            ? change.before
            : null,
        { preserveActivity: true, skipMaintenance: true },
      );
    }
  });
  for (const { sessionKey, entry } of entries) {
    if (
      parseAgentSessionKey(sessionKey)?.agentId !== agentId ||
      isInternalSessionEffectsKey(sessionKey) ||
      !canPreserve(entry)
    ) {
      continue;
    }
    if (followsDefault(entry) && config.channels?.modelByChannel) {
      const origin = sessionDeliveryOrigin(entry);
      const channel = sessionDeliveryChannel(entry);
      if (
        channel &&
        resolveChannelModelOverride({
          cfg: config,
          channel,
          groupId: entry.groupId,
          groupChatType: entry.chatType ?? origin?.chatType,
          groupChannel: entry.groupChannel,
          groupSubject: entry.subject,
          parentSessionKey: entry.parentSessionKey ?? sessionKey,
          directUserIds: [origin?.nativeDirectUserId, origin?.from, origin?.to],
        })
      ) {
        continue;
      }
    }
    const before = selectionSnapshot(entry);
    const auth = resolveCommandAuthProfileSelection({
      sessionEntry: entry,
      configuredAuthProfileId,
    });
    const after: ReturnType<typeof selectionSnapshot> = {
      ...before,
      providerOverride: model.provider,
      modelOverride: model.model,
      modelOverrideSource: entry.modelOverrideSource === "user" ? "user" : "auto",
      modelOverrideRouteResolution: "resolved",
      modelOverrideFallbackOriginProvider: model.provider,
      modelOverrideFallbackOriginModel: model.model,
      agentRuntimeOverride: resolveEffectiveAgentRuntime({
        cfg: config,
        agentId,
        sessionKey,
        provider: model.provider,
        modelId: model.model,
        sessionEntry: entry,
        mode: "execution",
      }),
      ...(auth
        ? {
            authProfileOverride: auth.id,
            authProfileOverrideSource:
              entry.authProfileOverride === auth.id &&
              entry.authProfileOverrideSource === "user-link"
                ? "user-link"
                : auth.source,
            authProfileOverrideCompactionCount:
              auth.source === "auto" ? entry.authProfileOverrideCompactionCount : undefined,
          }
        : {}),
    };
    params.assertCurrent();
    changes.push({ sessionKey, sessionId: entry.sessionId, before, after });
    await patchSessionEntryCore(
      { agentId, storePath, sessionKey },
      (current) =>
        current.sessionId === entry.sessionId &&
        canPreserve(current) &&
        isDeepStrictEqual(selectionSnapshot(current), before)
          ? after
          : null,
      {
        preserveActivity: true,
        skipMaintenance: true,
        assertCommitAllowed: params.assertCurrent,
      },
    );
  }
}
