import { splitTrailingAuthProfile } from "../../../../../src/agents/model-ref-profile.js";
import { isUserModelAuthProfileId } from "../../../../../src/state/user-model-account-id.js";
import type { ModelCatalogEntry } from "../../../api/types.ts";
import { registerModelControlsEnglish } from "../../../i18n/locales/en-model-controls.ts";
import { chatModelKey, normalizeChatModelProviderId } from "../../../lib/chat/model-ref.ts";
import type { ChatModelCatalogState } from "../../../lib/model-catalog-store.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { ChatComposerSnapshot } from "../session-message-cache.ts";

registerEnglishCatalog(registerModelControlsEnglish);

const CHAT_MODEL_PROVIDER_GROUP_ALIASES: Readonly<Record<string, string>> = {
  "google-gemini-cli": "google",
  "moonshot-ai": "moonshot",
  moonshotai: "moonshot",
  "opencode-go": "opencode",
  "opencode-zen": "opencode",
};

export function normalizeChatModelProviderGroupId(provider: string): string {
  const normalized = normalizeChatModelProviderId(provider);
  return CHAT_MODEL_PROVIDER_GROUP_ALIASES[normalized] ?? normalized;
}

export function prepareChatModelCatalog(catalog: ModelCatalogEntry[]) {
  const qualified = new Map<string, ModelCatalogEntry[]>();
  const ids = new Map<string, ModelCatalogEntry[]>();
  for (const entry of catalog) {
    const id = entry.id.trim();
    const key = chatModelKey(entry);
    const qualifiedRows = qualified.get(key) ?? [];
    qualifiedRows.push(entry);
    qualified.set(key, qualifiedRows);
    const idRows = ids.get(id) ?? [];
    idRows.push(entry);
    ids.set(id, idRows);
  }
  return {
    provider(value: string, providerHint = ""): string {
      const modelRef = value.trim();
      const qualifiedCatalogEntry = qualified.get(chatModelKey(modelRef))?.[0];
      if (qualifiedCatalogEntry) {
        return normalizeChatModelProviderGroupId(qualifiedCatalogEntry.provider);
      }
      const idMatches = ids.get(modelRef) ?? [];
      const normalizedHint = normalizeChatModelProviderId(providerHint);
      const hintOwnsRawId = idMatches.some(
        (entry) => normalizeChatModelProviderId(entry.provider) === normalizedHint,
      );
      if (normalizedHint && (idMatches.length === 0 || hintOwnsRawId)) {
        return normalizeChatModelProviderGroupId(normalizedHint);
      }
      if (idMatches.length === 1) {
        return normalizeChatModelProviderGroupId(idMatches[0]?.provider ?? "");
      }
      const separator = modelRef.indexOf("/");
      if (separator > 0) {
        return normalizeChatModelProviderGroupId(modelRef.slice(0, separator));
      }
      return "other";
    },
    entry(value: string): ModelCatalogEntry | undefined {
      const normalizedValue = chatModelKey(value);
      if (!normalizedValue) {
        return undefined;
      }
      const matches = qualified.get(normalizedValue) ?? [];
      if (matches.length > 0) {
        return (
          matches.find((candidate) => candidate.provider.trim().toLowerCase() === "openai") ??
          matches[0]
        );
      }
      const idMatches = ids.get(value.trim()) ?? [];
      return idMatches.length === 1 ? idMatches[0] : undefined;
    },
  };
}

export function resolveChatModelPickerLabel(
  entry: ModelCatalogEntry | undefined,
  fallbackLabel: string,
  runtimeId: string | null | undefined = entry?.agentRuntime?.id,
): string {
  if (!entry) {
    const { model, profile } = splitTrailingAuthProfile(fallbackLabel);
    if (profile && isUserModelAuthProfileId(profile)) {
      return t("chat.modelControls.savedPersonalAccountModel", { model });
    }
  }
  const label =
    entry && normalizeChatModelProviderId(entry.provider) === "openai"
      ? entry.name.trim() || fallbackLabel
      : fallbackLabel;
  if (runtimeId !== "codex" || !entry) {
    return label;
  }
  const runtimeIds = new Set([
    entry.agentRuntime?.id,
    ...(entry.runtimeChoices ?? []).map((choice) => choice.agentRuntime.id),
  ]);
  return runtimeIds.has("openclaw") && runtimeIds.has("codex") ? `${label} codex` : label;
}

export function resolveChatModelSnapshot(
  saved: ChatComposerSnapshot | undefined,
  sessionKey: string,
) {
  const catalogState: ChatModelCatalogState = { hasSnapshot: true, status: "offline" };
  return saved
    ? {
        catalog: [saved],
        catalogState,
        thinkingSession: { ...saved, model: saved.id, modelProvider: saved.provider },
        session: {
          key: sessionKey,
          kind: "direct" as const,
          updatedAt: 0,
          model: saved.id,
          modelProvider: saved.provider,
          modelOverrideSource: "user" as const,
          ...saved.contextWindowDisplay,
        },
      }
    : undefined;
}

export function isModelCatalogLoading(state: ChatModelCatalogState | undefined) {
  return Boolean(
    state &&
    (state.status === "idle" ||
      state.status === "loading" ||
      (state.status === "ready" && state.pendingProviders?.length)),
  );
}
