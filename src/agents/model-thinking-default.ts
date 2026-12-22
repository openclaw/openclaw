import type { ThinkLevel } from "../auto-reply/thinking.shared.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveLegacyGoogleAdaptiveLevel } from "./google-adaptive-thinking.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { buildConfiguredModelCatalog } from "./model-selection-shared.js";
import {
  buildThinkingCatalog,
  resolveThinkingDefaultCore,
  resolveThinkingSelectionCore,
} from "./model-thinking-default-core.js";
export {
  resolveConfiguredThinkingDefaultCore as resolveConfiguredThinkingDefault,
  resolveThinkingDefaultCore as resolveThinkingDefault,
  resolveThinkingSelectionCore as resolveThinkingSelection,
} from "./model-thinking-default-core.js";

/** Resolves thinking default after loading runtime catalog only when needed. */
export async function resolveThinkingDefaultWithRuntimeCatalogCore(params: {
  cfg: OpenClawConfig;
  provider: string;
  model: string;
  agentId?: string;
  loadRuntimeCatalog: () => Promise<ModelCatalogEntry[]>;
  agentRuntime?: string | null;
}): Promise<ThinkLevel> {
  const configuredCatalog = buildConfiguredModelCatalog({ cfg: params.cfg });
  const configuredSelectedEntry = configuredCatalog.find(
    (entry) => entry.provider === params.provider && entry.id === params.model,
  );
  const needsRuntimeCatalog = configuredSelectedEntry?.reasoning === undefined;
  const runtimeCatalog = needsRuntimeCatalog ? await params.loadRuntimeCatalog() : undefined;
  const runtimeSelectedEntry = runtimeCatalog?.find(
    (entry) => entry.provider === params.provider && entry.id === params.model,
  );
  // A runtime row for the selected model is authoritative; otherwise authored rows gain the
  // bundled row's thinking facts they omit.
  const catalog =
    runtimeSelectedEntry && runtimeCatalog ? runtimeCatalog : buildThinkingCatalog(params);
  return resolveThinkingDefaultCore({
    cfg: params.cfg,
    agentId: params.agentId,
    provider: params.provider,
    model: params.model,
    catalog,
    agentRuntime: params.agentRuntime,
  });
}

/** Leave saved Google intent intact until the authenticated attempt selects its API. */
export function resolveAttemptThinkingSelection(
  params: Parameters<typeof resolveThinkingSelectionCore>[0],
) {
  const selection = resolveThinkingSelectionCore(params);
  return resolveLegacyGoogleAdaptiveLevel({
    level: selection.requestedLevel,
    provider: params.provider,
    modelId: params.model,
  })
    ? { ...selection, level: selection.requestedLevel }
    : selection;
}
