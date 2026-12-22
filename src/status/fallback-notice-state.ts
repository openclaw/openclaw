import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AutoFallbackPrimaryProbe } from "../agents/agent-scope.js";
import { areRuntimeModelRefsEquivalent } from "../agents/model-runtime-aliases.js";
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

// Only a matching recorded fallback transition needs runtime alias resolution.
// Reject absent or stale notices before that resolution can discover plugins.
export type FallbackNoticeState = Pick<SessionEntry, "fallbackNotice">;

export function resolveActiveFallbackModel(params: {
  selectedProvider: string;
  selectedModel?: string;
  config: OpenClawConfig;
  entry?: FallbackNoticeState;
  autoFallbackPrimaryProbe?: AutoFallbackPrimaryProbe;
}) {
  const { config, entry, autoFallbackPrimaryProbe: probe } = params;
  if (!params.selectedModel) {
    return undefined;
  }
  const selected = `${params.selectedProvider}/${params.selectedModel}`;
  if (
    probe?.fallbackProvider &&
    probe.fallbackModel &&
    !areRuntimeModelRefsEquivalent(selected, `${probe.fallbackProvider}/${probe.fallbackModel}`, {
      config,
    })
  ) {
    return { provider: probe.fallbackProvider, model: probe.fallbackModel };
  }
  const notice = entry?.fallbackNotice;
  if (!notice || !areRuntimeModelRefsEquivalent(selected, notice.selectedModel, { config })) {
    return undefined;
  }
  return resolveActiveFallbackState({
    selectedModelRef: notice.selectedModel,
    activeModelRef: notice.activeModel,
    config,
    state: entry,
  }).active
    ? (parseProviderModelRef(notice.activeModel) ?? undefined)
    : undefined;
}

export function resolveActiveFallbackState(params: {
  selectedModelRef: string;
  activeModelRef: string;
  config?: OpenClawConfig;
  state?: FallbackNoticeState;
}): { active: boolean; reason?: string } {
  const selected = normalizeOptionalString(params.state?.fallbackNotice?.selectedModel);
  const active = normalizeOptionalString(params.state?.fallbackNotice?.activeModel);
  const reason = normalizeOptionalString(params.state?.fallbackNotice?.reason);
  const fallbackActive =
    selected === params.selectedModelRef &&
    active === params.activeModelRef &&
    !areRuntimeModelRefsEquivalent(params.selectedModelRef, params.activeModelRef, {
      config: params.config,
    });
  return {
    active: fallbackActive,
    reason: fallbackActive ? reason : undefined,
  };
}
