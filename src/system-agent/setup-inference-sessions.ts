import { isDeepStrictEqual } from "node:util";
import { resolveNativeModelPrimary } from "../agents/agent-scope-config.js";
import { resolveCommandAuthProfileSelection } from "../agents/command/attempt-auth-selection.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import { resolveModelRefWithConfiguredAliases } from "../agents/model-selection-shared.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
import { resolveChannelModelOverride } from "../channels/model-overrides.js";
import { resolveSessionConfiguredAuthProfileId } from "../config/sessions/auth-profile-override-provenance.js";
import { isInternalSessionEffectsKey } from "../config/sessions/internal-session-key.js";
import {
  hasSessionAutoModelFallbackProvenance,
  resolveSessionModelOverrideSource,
} from "../config/sessions/model-override-provenance.js";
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
  candidateConfig: OpenClawConfig;
  agentId: string;
  assertCurrent: () => void;
  captureUndo: (undo: () => Promise<void>) => void;
}): Promise<void> {
  const { config, agentId } = params;
  const model = resolveDefaultModelForAgent({ cfg: config, agentId });
  if (!model) {
    return;
  }
  const candidateModel = resolveDefaultModelForAgent({ cfg: params.candidateConfig, agentId });
  const candidateAuthProfileId = splitTrailingAuthProfile(
    resolveNativeModelPrimary(params.candidateConfig, agentId) ?? "",
  ).profile;
  const canPreserve = (entry: SessionEntry, sessionKey: string) => {
    if (followsDefault(entry)) {
      return true;
    }
    if (entry.modelSelectionLocked || !resolveSessionModelOverrideSource(entry)) {
      return false;
    }
    const selected = resolveSessionModelRef(config, entry, agentId);
    if (!selected) {
      return false;
    }
    if (selected.provider === model.provider && selected.model === model.model) {
      return true;
    }
    const beforeAuth = resolveCommandAuthProfileSelection({ sessionEntry: entry });
    const afterAuth = resolveCommandAuthProfileSelection({
      sessionEntry: entry,
      configuredAuthProfileId: resolveSessionConfiguredAuthProfileId(
        entry,
        selected.provider === candidateModel?.provider && selected.model === candidateModel?.model
          ? candidateAuthProfileId
          : undefined,
      ),
    });
    const runtime = (cfg: OpenClawConfig) =>
      resolveEffectiveAgentRuntime({
        cfg,
        agentId,
        sessionKey,
        provider: selected.provider,
        modelId: selected.model,
        sessionEntry: entry,
        mode: "execution",
      });
    return beforeAuth?.id !== afterAuth?.id || runtime(config) !== runtime(params.candidateConfig);
  };
  const configuredAuthProfileId = splitTrailingAuthProfile(
    resolveNativeModelPrimary(config, agentId) ?? "",
  ).profile;
  const storePath = resolveSessionStorePathCore(config.session?.store, { agentId });
  const entries = await readSessionEntrySummariesInWorker({ agentId, storePath });
  params.assertCurrent();
  const changes: {
    sessionKey: string;
    before: ReturnType<typeof selectionSnapshot>;
    after: ReturnType<typeof selectionSnapshot>;
  }[] = [];
  params.captureUndo(async () => {
    for (const change of changes.toReversed()) {
      await patchSessionEntryCore(
        { agentId, storePath, sessionKey: change.sessionKey },
        (current) =>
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
      !canPreserve(entry, sessionKey)
    ) {
      continue;
    }
    let selectedModel = model;
    if (resolveSessionModelOverrideSource(entry)) {
      const selected = resolveSessionModelRef(config, entry, agentId);
      if (!selected) {
        continue;
      }
      selectedModel = selected;
    }
    if (followsDefault(entry) && config.channels?.modelByChannel) {
      const origin = sessionDeliveryOrigin(entry);
      const channel = sessionDeliveryChannel(entry);
      const channelOverride = channel
        ? resolveChannelModelOverride({
            cfg: config,
            channel,
            groupId: entry.groupId,
            groupChatType: entry.chatType ?? origin?.chatType,
            groupChannel: entry.groupChannel,
            groupSubject: entry.subject,
            parentSessionKey: entry.parentSessionKey ?? sessionKey,
            directUserIds: [origin?.nativeDirectUserId, origin?.from, origin?.to],
          })
        : null;
      if (channelOverride) {
        const resolved = resolveModelRefWithConfiguredAliases({
          cfg: config,
          agentId,
          raw: channelOverride.model,
          defaultProvider: model.provider,
        });
        if (!resolved) {
          continue;
        }
        selectedModel = resolved.ref;
      }
    }
    const selectedIsDefault =
      selectedModel.provider === model.provider && selectedModel.model === model.model;
    const before = selectionSnapshot(entry);
    const auth = resolveCommandAuthProfileSelection({
      sessionEntry: entry,
      configuredAuthProfileId: resolveSessionConfiguredAuthProfileId(
        entry,
        selectedIsDefault ? configuredAuthProfileId : undefined,
      ),
    });
    const after: ReturnType<typeof selectionSnapshot> = {
      ...before,
      providerOverride: selectedModel.provider,
      modelOverride: selectedModel.model,
      modelOverrideSource: resolveSessionModelOverrideSource(entry) === "user" ? "user" : "auto",
      modelOverrideRouteResolution: "resolved",
      ...((
        resolveSessionModelOverrideSource(entry) === "user"
          ? selectedIsDefault
          : followsDefault(entry) || !hasSessionAutoModelFallbackProvenance(entry)
      )
        ? {
            modelOverrideFallbackOriginProvider: selectedModel.provider,
            modelOverrideFallbackOriginModel: selectedModel.model,
          }
        : {}),
      agentRuntimeOverride: resolveEffectiveAgentRuntime({
        cfg: config,
        agentId,
        sessionKey,
        provider: selectedModel.provider,
        modelId: selectedModel.model,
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
                : "user",
            authProfileOverrideCompactionCount: undefined,
          }
        : {
            authProfileOverride: undefined,
            authProfileOverrideSource: "implicit",
            authProfileOverrideCompactionCount: undefined,
          }),
    };
    params.assertCurrent();
    changes.push({ sessionKey, before, after });
    await patchSessionEntryCore(
      { agentId, storePath, sessionKey },
      (current) =>
        canPreserve(current, sessionKey) && isDeepStrictEqual(selectionSnapshot(current), before)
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
