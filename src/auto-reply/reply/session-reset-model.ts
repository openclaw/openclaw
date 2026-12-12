import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveAgentDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { prepareAuthProfileProvider } from "../../agents/auth-profiles/store-runtime.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { resolveModelRefFromString } from "../../agents/model-selection-shared.js";
import { createModelVisibilityPolicy } from "../../agents/model-visibility-policy.js";
import type { InternalSessionEntry as SessionEntry } from "../../config/sessions.js";
import { SessionWorkStartInvalidatedError } from "../../config/sessions/lifecycle.js";
import {
  adoptPersistedSessionSnapshot,
  SESSION_MODEL_OVERRIDE_TRANSACTION_FIELDS,
} from "../../config/sessions/session-snapshot-merge.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { applyModelOverrideWithAuthProfileCompatibility } from "../../sessions/auth-profile-preservation.js";
import { ModelSelectionLockedError } from "../../sessions/model-overrides.js";
import {
  projectChannelCommandText,
  readChannelCommandSource,
  sliceChannelCommandSource,
  trimChannelCommandSource,
} from "../command-source.js";
import type { TemplateContext } from "../templating.js";
import { createCommandSourceCleanup } from "./directive-parsing.js";
import { isKnownModelSelectionProvider } from "./model-runtime-normalization.js";
import {
  modelKey,
  resolveModelDirectiveSelection,
  type ModelAliasIndex,
  type ModelDirectiveSelection,
} from "./model-selection-directive.js";
import { publishReplySessionEntry, type ReplySessionEntryHandle } from "./session-entry-handle.js";

export async function applyResetModelOverride(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  bodyStripped?: string;
  sessionCtx: TemplateContext;
  sessionEntry?: SessionEntry;
  sessionEntryHandle?: ReplySessionEntryHandle;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  defaultProvider: string;
  defaultModel: string | undefined;
  aliasIndex: ModelAliasIndex;
  modelCatalog?: ModelCatalogEntry[];
}): Promise<void> {
  const renderedBody = normalizeOptionalString(params.bodyStripped);
  const source = readChannelCommandSource(params.sessionCtx);
  const payloadSource =
    renderedBody && source?.text.endsWith(renderedBody)
      ? sliceChannelCommandSource(source, source.text.length - renderedBody.length)
      : undefined;
  const projectedPayload = payloadSource ? projectChannelCommandText(payloadSource) : undefined;
  const rawBody = projectedPayload?.trim() ?? renderedBody;
  if (!rawBody) {
    return;
  }

  // Only the leading one or two words can name a model; keep the prompt's own
  // line breaks and indentation intact after them.
  const leading = /^(\S+)(?:\s+(\S+))?/.exec(rawBody);
  const [, first, second] = leading ?? [];
  if (!first) {
    return;
  }

  let catalog = params.modelCatalog;
  if (!catalog) {
    const { readPreparedModelCatalog } = await import("../../agents/prepared-model-catalog.js");
    catalog = await readPreparedModelCatalog({
      config: params.cfg,
      ...(params.agentId ? { agentId: params.agentId } : {}),
      ...(params.agentDir ? { agentDir: params.agentDir } : {}),
      ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
      readOnly: true,
    });
  }
  const modelPolicy = createModelVisibilityPolicy({
    cfg: params.cfg,
    catalog,
    defaultProvider: params.defaultProvider,
    defaultModel: params.defaultModel
      ? { provider: params.defaultProvider, model: params.defaultModel }
      : undefined,
    agentId: params.agentId,
  });
  const allowedModelKeys = modelPolicy.allowedKeys;
  const providers = new Set([...allowedModelKeys].map((key) => key.split("/", 1)[0]));
  const resolveSelection = (raw: string, explicitRef = false) => {
    const parsed = resolveModelRefFromString({
      cfg: params.cfg,
      agentId: params.agentId,
      raw,
      defaultProvider: params.defaultProvider,
      aliasIndex: params.aliasIndex,
    });
    if (!parsed) {
      return undefined;
    }
    const exact =
      explicitRef ||
      parsed.alias ||
      allowedModelKeys.has(modelKey(parsed.ref.provider, parsed.ref.model));
    if (
      (exact && !modelPolicy.allows(parsed.ref)) ||
      (!exact && !providers.has(normalizeProviderId(raw)) && raw.length < 6)
    ) {
      return undefined;
    }
    const resolved = resolveModelDirectiveSelection({
      raw,
      defaultProvider: params.defaultProvider,
      defaultModel: params.defaultModel,
      aliasIndex: params.aliasIndex,
      allowedModelKeys,
      modelPolicy,
      cfg: params.cfg,
      agentId: params.agentId,
    }).selection;
    // Bare text needs a finite hint match; explicit refs and configured aliases
    // use policy independently of inventory. Neither can invent a provider.
    return resolved &&
      (exact || allowedModelKeys.has(modelKey(resolved.provider, resolved.model))) &&
      isKnownModelSelectionProvider({ cfg: params.cfg, catalog, provider: resolved.provider })
      ? resolved
      : undefined;
  };

  let selection: ModelDirectiveSelection | undefined;
  let consumed = 1;

  // `/new default` mirrors `/model default`: clear a pinned session model so
  // the fresh session resolves the configured default.
  if (/^default$/i.test(first) && params.defaultModel) {
    selection = {
      provider: params.defaultProvider,
      model: params.defaultModel,
      isDefault: true,
      resetToDefault: true,
    };
  }

  if (!selection && providers.has(normalizeProviderId(first)) && second) {
    // Inventory disambiguates `provider model prompt` from `provider prompt`.
    // Uncataloged model ids remain explicit through provider/model syntax.
    const composite = `${normalizeProviderId(first)}/${second}`;
    selection = resolveSelection(composite);
    if (selection) {
      consumed = 2;
    }
  }

  if (!selection) {
    selection = resolveSelection(first, first.includes("/"));
  }

  if (!selection) {
    return;
  }

  const consumedPattern = consumed === 2 ? /^\S+\s+\S+/ : /^\S+/;
  let cleanedBody = rawBody.replace(consumedPattern, "").trim();
  let commandBody = cleanedBody;
  if (payloadSource && projectedPayload !== undefined) {
    const cleanup = createCommandSourceCleanup(payloadSource);
    cleanup.remove(
      0,
      projectedPayload.length -
        projectedPayload.trimStart().length +
        consumedPattern.exec(rawBody)![0].length,
    );
    const cleanedSource = trimChannelCommandSource(cleanup.finishSource());
    cleanedBody = cleanedSource.text;
    commandBody = projectChannelCommandText(cleanedSource).trimStart();
    params.sessionCtx.ChannelContext = {
      ...params.sessionCtx.ChannelContext,
      chat: {
        ...params.sessionCtx.ChannelContext?.chat,
        commandSource: cleanedSource,
        commandInvocationText: cleanedBody,
      },
    };
  }
  params.sessionCtx.commandText = commandBody;
  params.sessionCtx.agentText = cleanedBody;
  params.sessionCtx.BodyStripped = cleanedBody;
  params.sessionCtx.BodyForCommands = commandBody;

  const agentDir =
    params.agentDir ??
    resolveAgentDir(params.cfg, params.agentId ?? resolveDefaultAgentId(params.cfg));
  const { sessionEntryHandle, sessionStore, sessionKey, storePath } = params;
  const sessionEntry = sessionEntryHandle?.getCurrent() ?? params.sessionEntry;
  if (!sessionEntry || !sessionKey) {
    return;
  }
  const pinnedProfile = sessionEntry.authProfileOverride?.trim();
  const recordedProvider = pinnedProfile
    ? await prepareAuthProfileProvider({ agentDir, profileId: pinnedProfile })
    : undefined;
  const initialSessionEntry = { ...sessionEntry };
  const nextSessionEntry = { ...sessionEntry };
  applyModelOverrideWithAuthProfileCompatibility({
    cfg: params.cfg,
    agentDir,
    entry: nextSessionEntry,
    currentProvider:
      sessionEntry.providerOverride?.trim() ||
      sessionEntry.modelProvider?.trim() ||
      params.defaultProvider,
    selection,
    explicitDefaultSelection: selection.isDefault,
    recordedProvider,
  });
  let appliedEntry = nextSessionEntry;
  if (storePath) {
    const { persistReplySessionEntry } = await import("./session-entry-persistence.js");
    const persistence = await persistReplySessionEntry({
      storePath,
      sessionKey,
      initialEntry: initialSessionEntry,
      entry: nextSessionEntry,
      touchedFields: SESSION_MODEL_OVERRIDE_TRANSACTION_FIELDS,
      requireModelSelectionUnlocked: true,
    });
    if (persistence.status === "lifecycle-invalidated") {
      throw new SessionWorkStartInvalidatedError(persistence.error, {
        reason: persistence.reason,
      });
    }
    if (persistence.status === "model-selection-locked") {
      throw new ModelSelectionLockedError();
    }
    appliedEntry = persistence.entry;
  }
  adoptPersistedSessionSnapshot(sessionEntry, appliedEntry);
  publishReplySessionEntry({ sessionEntryHandle, sessionStore, sessionKey }, sessionEntry);
}
