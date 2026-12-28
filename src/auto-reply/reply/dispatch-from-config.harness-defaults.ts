import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { DEFAULT_PROVIDER } from "../../agents/defaults.js";
import { resolveAgentHarnessDeliveryDefaults } from "../../agents/harness/selection-decision.js";
import {
  buildModelAliasIndex,
  resolveDefaultModelForAgent,
  resolveModelRefFromString,
} from "../../agents/model-selection.js";
import { resolveSessionRuntimeOverrideForProvider } from "../../agents/session-runtime-compat.js";
import { resolveChannelModelOverride } from "../../channels/model-overrides.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readPreparedSessionEntryChange } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { resolveSqliteSessionKey } from "../../config/sessions/session-accessor.sqlite-scope-helpers.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolvePluginMetadataSnapshotAsync } from "../../plugins/plugin-metadata-snapshot.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import {
  prepareSessionRowPublicationScope,
  sessionChangeAffectsStoredRow,
} from "../../sessions/session-row-facts.js";
import { resolveStoredModelOverrideAsync } from "../../sessions/stored-model-overrides.js";
import {
  sessionDeliveryChannel,
  sessionDeliveryOrigin,
} from "../../utils/delivery-context.read.js";
import { isNativeCommandTurn, resolveCommandTurnContext } from "../command-turn-context.js";
import type { FinalizedMsgContext } from "../templating.js";
import { normalizeVerboseLevel } from "../thinking.js";
import type { ReplyRunVerbosity } from "./get-reply.types.js";

type HarnessSourceVisibleRepliesDefault = "automatic" | "message_tool";

type HarnessTurnDeliveryDefaults = {
  visibleReplies?: HarnessSourceVisibleRepliesDefault;
  groupedToolProgress: boolean;
};

type HarnessDefaultCandidate = {
  provider: string;
  model?: string;
};

export function createShouldEmitVerboseProgress(params: {
  agentId?: string;
  sessionKey?: string;
  storePath?: string;
  initialExplicitLevel?: string;
  fallbackLevel: string;
  assertCurrent?: () => void;
}) {
  let runVerbosity: ReplyRunVerbosity | undefined;
  let explicitLevel = normalizeVerboseLevel(params.initialExplicitLevel ?? "");
  let release = () => {};
  if (params.agentId && params.storePath && params.sessionKey) {
    const sessionKey = resolveSqliteSessionKey(params.sessionKey, params.agentId);
    const scope = {
      ...prepareSessionRowPublicationScope([params.storePath]),
      agentId: params.agentId,
      sessionKeys: [sessionKey],
    };
    release = sessionChanges.subscribeFacts((change) => {
      if (!sessionChangeAffectsStoredRow(change, scope)) {
        return;
      }
      const committed = readPreparedSessionEntryChange(change, sessionKey);
      if (committed?.entry) {
        explicitLevel = normalizeVerboseLevel(committed.entry.verboseLevel ?? "");
      } else if ("facts" in change && change.facts?.kind === "removed") {
        explicitLevel = undefined;
      }
    });
  }
  const resolveLevel = () =>
    runVerbosity?.verboseLevelOverride ??
    explicitLevel ??
    runVerbosity?.resolvedVerboseLevel ??
    normalizeVerboseLevel(params.fallbackLevel) ??
    "off";
  const shouldEmitAsync = async (full: boolean) => {
    params.assertCurrent?.();
    const level = resolveLevel();
    return full ? level === "full" : level !== "off";
  };
  return {
    release,
    noteRunVerbosity: (settings: ReplyRunVerbosity) => {
      runVerbosity = settings;
    },
    shouldEmit: () => resolveLevel() !== "off",
    shouldEmitFull: () => resolveLevel() === "full",
    shouldEmitAsync: () => shouldEmitAsync(false),
    shouldEmitFullAsync: () => shouldEmitAsync(true),
  };
}

export async function resolveVisibleRepliesPolicy(params: {
  cfg: OpenClawConfig;
  chatType?: string;
  ctx: FinalizedMsgContext;
  entry?: SessionEntry;
  sessionAgentId: string;
  sessionKey?: string;
  sessionStore?: Record<string, SessionEntry>;
  turnModelOverride?: string;
  metadataSnapshot?: PluginMetadataSnapshot;
  includeGroupedToolProgress?: boolean;
}): Promise<{
  configuredVisibleReplies?: "automatic" | "message_tool";
  harnessDefaultVisibleReplies?: "automatic" | "message_tool";
  harnessGroupedToolProgress?: boolean;
}> {
  const isGroup = params.chatType === "group" || params.chatType === "channel";
  const configuredVisibleReplies = isGroup
    ? (params.cfg.messages?.groupChat?.visibleReplies ?? params.cfg.messages?.visibleReplies)
    : params.cfg.messages?.visibleReplies;
  const needsVisibleRepliesDefaults = configuredVisibleReplies === undefined && !isGroup;
  const needsGroupedToolProgress = params.includeGroupedToolProgress === true;
  const harnessDefaults =
    needsVisibleRepliesDefaults || needsGroupedToolProgress
      ? await resolveHarnessTurnDeliveryDefaults(params)
      : undefined;
  const harnessDefaultVisibleReplies = needsVisibleRepliesDefaults
    ? harnessDefaults?.visibleReplies
    : undefined;
  const harnessGroupedToolProgress =
    needsGroupedToolProgress && harnessDefaults?.groupedToolProgress === true;
  return { configuredVisibleReplies, harnessDefaultVisibleReplies, harnessGroupedToolProgress };
}

async function resolveHarnessTurnDeliveryDefaults(params: {
  cfg: OpenClawConfig;
  ctx: FinalizedMsgContext;
  entry?: SessionEntry;
  sessionAgentId: string;
  sessionKey?: string;
  sessionStore?: Record<string, SessionEntry>;
  turnModelOverride?: string;
  metadataSnapshot?: PluginMetadataSnapshot;
}): Promise<HarnessTurnDeliveryDefaults | undefined> {
  if (isNativeCommandTurn(resolveCommandTurnContext(params.ctx))) {
    return undefined;
  }
  try {
    const allowPluginNormalization = params.cfg.plugins?.enabled !== false;
    const metadataSnapshot = allowPluginNormalization
      ? (params.metadataSnapshot ??
        (await resolvePluginMetadataSnapshotAsync({
          config: params.cfg,
          allowWorkspaceScopedCurrent: true,
        })))
      : null;
    const modelContext = {
      cfg: params.cfg,
      agentId: params.sessionAgentId,
      allowPluginNormalization,
      manifestPlugins: metadataSnapshot ?? [],
    };
    const defaultModelRef = resolveDefaultModelForAgent(modelContext);
    const defaultProvider = defaultModelRef?.provider ?? DEFAULT_PROVIDER;
    const selectionContext = { ...modelContext, defaultProvider };
    const aliasIndex = buildModelAliasIndex(selectionContext);
    const resolveModelCandidate = (raw: string) =>
      resolveModelRefFromString({ ...selectionContext, raw, aliasIndex })?.ref;
    const parentSessionKey =
      params.entry?.parentSessionKey ??
      params.ctx.ModelParentSessionKey ??
      params.ctx.ParentSessionKey;
    const channelModelOverride = params.cfg.channels?.modelByChannel
      ? resolveChannelModelOverride({
          cfg: params.cfg,
          channel:
            sessionDeliveryChannel(params.entry) ??
            params.ctx.OriginatingChannel ??
            params.ctx.Provider ??
            params.ctx.Surface,
          groupId: params.entry?.groupId,
          groupChatType: params.entry?.chatType ?? params.ctx.ChatType,
          groupChannel: params.entry?.groupChannel ?? params.ctx.GroupChannel,
          groupSubject: params.entry?.subject ?? params.ctx.GroupSubject,
          parentSessionKey,
          directUserIds: [
            sessionDeliveryOrigin(params.entry)?.nativeDirectUserId,
            sessionDeliveryOrigin(params.entry)?.from,
            sessionDeliveryOrigin(params.entry)?.to,
            params.ctx.OriginatingTo,
            params.ctx.From,
            params.ctx.SenderId,
          ],
        })
      : undefined;
    const channelModelCandidate = channelModelOverride
      ? resolveModelCandidate(channelModelOverride.model)
      : undefined;
    const storedModelRef = await resolveStoredModelOverrideAsync({
      loadSessionEntry: (sessionKey) => {
        const agentId = resolveSessionAgentId({
          sessionKey,
          config: params.cfg,
          fallbackAgentId: params.sessionAgentId,
        });
        const storePath = resolveSessionStorePathCore(params.cfg.session?.store, { agentId });
        return readSessionEntryReadOnlyInWorker({
          agentId,
          storePath,
          sessionKey,
          readConsistency: "latest",
        });
      },
      sessionEntry: params.entry,
      sessionStore: params.sessionStore,
      sessionKey: params.sessionKey,
      parentSessionKey,
      defaultProvider,
    });
    const storedModelCandidate = storedModelRef
      ? {
          provider: storedModelRef.provider ?? defaultProvider,
          model: storedModelRef.model,
        }
      : undefined;
    const turnModelCandidate = params.turnModelOverride
      ? resolveModelCandidate(params.turnModelOverride)
      : undefined;
    const resolveCandidateDefault = (
      candidate: HarnessDefaultCandidate,
    ): HarnessTurnDeliveryDefaults | undefined => {
      const agentHarnessRuntimeOverride = resolveSessionRuntimeOverrideForProvider({
        provider: candidate.provider,
        entry: params.entry,
        cfg: params.cfg,
      });
      const defaults = resolveAgentHarnessDeliveryDefaults({
        provider: candidate.provider,
        modelId: candidate.model,
        config: params.cfg,
        agentId: params.sessionAgentId,
        sessionKey: params.sessionKey,
        agentHarnessId: resolveSessionPinnedHarnessId(params.entry),
        agentHarnessRuntimeOverride,
      });
      if (!defaults) {
        return undefined;
      }
      const visibleReplies = defaults.visibleReplies ?? defaults.sourceVisibleReplies;
      return {
        ...(visibleReplies ? { visibleReplies } : {}),
        groupedToolProgress: defaults.groupedToolProgress === true,
      };
    };
    const selectedModelCandidate =
      turnModelCandidate ?? storedModelCandidate ?? channelModelCandidate;
    if (selectedModelCandidate) {
      return resolveCandidateDefault(selectedModelCandidate);
    }
    const sourceProvider = normalizeOptionalString(
      sessionDeliveryOrigin(params.entry)?.provider ?? params.ctx.Provider ?? params.ctx.Surface,
    );
    if (sourceProvider) {
      const sourceDefault = resolveCandidateDefault({ provider: sourceProvider });
      if (sourceDefault) {
        return sourceDefault;
      }
    }
    return defaultModelRef && resolveCandidateDefault(defaultModelRef);
  } catch (error) {
    logVerbose(
      `dispatch-from-config: could not resolve harness visible-reply defaults: ${formatErrorMessage(error)}`,
    );
    return undefined;
  }
}
