import { normalizeMimeType } from "@openclaw/media-core/mime";
import type { ActiveMediaModel } from "../../../packages/media-understanding-common/src/active-model.js";
import { findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { resolveModelRefFromString, type ModelAliasIndex } from "../../agents/model-selection.js";
import { resolveSessionChannelModelOverride } from "../../channels/model-overrides.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import { loadSessionEntryReadOnly } from "../../config/sessions/session-accessor.js";
import type { GroupKeyResolution, SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isModelSelectionLocked } from "../../sessions/model-overrides.js";
import type { MsgContext } from "../templating.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import type { ReplySessionPreprocessingState } from "./session-init.types.js";
import { resolveReplyStoredModelSelection } from "./stored-model-override.js";

export function resolveActiveMediaModel(
  provider: string,
  model: string | undefined,
  catalog: readonly ModelCatalogEntry[] | undefined,
): ActiveMediaModel | undefined {
  return model
    ? { provider, model, api: findModelInCatalog(catalog ?? [], provider, model)?.api }
    : undefined;
}

type ReplyOverrideModelParams = {
  cfg: OpenClawConfig;
  agentId: string;
  ctx: MsgContext;
  groupResolution: GroupKeyResolution | undefined;
  sessionEntry: SessionEntry;
  sessionStore: Record<string, SessionEntry>;
  loadSessionEntry?: (sessionKey: string) => SessionEntry | undefined;
  sessionKey: string;
  defaultProvider: string;
  defaultModel: string | undefined;
  aliasIndex: ModelAliasIndex;
  provider: string;
  model: string | undefined;
  hasResolvedTurnModelOverride: boolean;
  producingRunModel?: { provider: string; model: string };
};

/**
 * Channel, stored session, and producing-run precedence over the turn model. Read-only, so the Ogg
 * check before session initialization and the reply selection after it apply the same rules.
 */
export async function resolveReplyOverrideModel(params: ReplyOverrideModelParams) {
  const { cfg, ctx, sessionEntry, sessionKey, defaultProvider, defaultModel } = params;
  const { hasResolvedTurnModelOverride, producingRunModel } = params;
  const locked = isModelSelectionLocked(sessionEntry);
  const channelOverride = cfg.channels?.modelByChannel
    ? resolveSessionChannelModelOverride({
        cfg,
        sessionEntry,
        sessionKey,
        ctx,
        groupResolution: params.groupResolution,
      })
    : null;
  const channelRef =
    channelOverride && !hasResolvedTurnModelOverride && !locked
      ? resolveModelRefFromString({
          cfg,
          agentId: params.agentId,
          raw: channelOverride.model,
          defaultProvider,
          aliasIndex: params.aliasIndex,
        })?.ref
      : undefined;
  const primaryProvider = channelRef?.provider ?? defaultProvider;
  const primaryModel = channelRef?.model ?? defaultModel;
  const stored = await resolveReplyStoredModelSelection({
    sessionEntry,
    sessionStore: params.sessionStore,
    loadSessionEntry: params.loadSessionEntry,
    sessionKey,
    parentSessionKey:
      sessionEntry.parentSessionKey ?? ctx.ModelParentSessionKey ?? ctx.ParentSessionKey,
    defaultProvider,
    defaultModel,
    primaryProvider,
    primaryModel,
    sessionModelSelectionLocked: locked,
    hasResolvedTurnModelOverride,
  });
  const unpinned = !hasResolvedTurnModelOverride && !stored.hasEffectiveStoredModelOverride;
  const fallback = unpinned ? (channelRef ?? (locked ? undefined : producingRunModel)) : undefined;
  const selected = stored.modelOverride ??
    fallback ?? { provider: params.provider, model: params.model };
  return {
    provider: selected.provider,
    model: selected.model,
    primaryProvider,
    primaryModel,
    autoFallbackPrimaryProbe: stored.autoFallbackPrimaryProbe,
  };
}

/**
 * The override model an Ogg upload is checked against. Media understanding runs before session
 * initialization so spoken commands are read in time. Returns null, which keeps transcription, when
 * the reply model is chosen later: scheduled runs and a due retry of the primary model.
 * Other late changes to a model without Ogg use the per-attempt upload fallback.
 */
export async function resolveOggReplyModel(
  params: Omit<
    ReplyOverrideModelParams,
    | "groupResolution"
    | "sessionEntry"
    | "sessionStore"
    | "loadSessionEntry"
    | "sessionKey"
    | "producingRunModel"
  > & {
    session: ReplySessionPreprocessingState | undefined;
    catalog: readonly ModelCatalogEntry[] | undefined;
    opts:
      | Pick<InternalGetReplyOptions, "scheduledAutomation" | "internalEventExecution">
      | undefined;
  },
): Promise<ActiveMediaModel | null | undefined> {
  const { session, catalog, opts, ...selection } = params;
  const { agentId, ctx } = selection;
  if (!session || !ctx.media?.some((fact) => normalizeMimeType(fact.contentType) === "audio/ogg")) {
    return undefined;
  }
  const sessionEntry = session.sessionEntry ?? { sessionId: "", updatedAt: 0 };
  // A locked session also discards a turn override after initialization.
  const discardsTurn =
    selection.hasResolvedTurnModelOverride && isModelSelectionLocked(sessionEntry);
  if (opts?.scheduledAutomation || discardsTurn) {
    return null;
  }
  const { sessionKey, storePath } = session;
  const reply = await resolveReplyOverrideModel({
    ...selection,
    groupResolution: resolveGroupSessionKey(ctx) ?? undefined,
    sessionEntry,
    sessionStore: {},
    loadSessionEntry: (key) => loadSessionEntryReadOnly({ agentId, storePath, sessionKey: key }),
    sessionKey,
    producingRunModel: opts?.internalEventExecution?.producingRunModel,
  });
  return reply.autoFallbackPrimaryProbe
    ? null
    : resolveActiveMediaModel(reply.provider, reply.model, catalog);
}
