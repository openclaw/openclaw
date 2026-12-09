import { createMemo, Show } from "solid-js";
import { normalizeAgentModelRefForConfig } from "../../../../src/config/model-input.js";
import type { ModelCatalogEntry } from "../../api/types.ts";
import {
  ModelChainFallbacks,
  chainIssueLabel,
} from "../../components/solid/model-chain-editor.tsx";
import { ModelPicker } from "../../components/solid/model-picker.tsx";
import { SettingsSelect } from "../../components/solid/settings-select.tsx";
import { SettingsRow } from "../../components/solid/settings-ui.tsx";
import {
  resolveAgentConfig,
  resolveModelFallbacks,
  resolveModelPrimary,
} from "../../lib/agents/display.ts";
import {
  modelChainEntryFromRef,
  modelChainEntryKey,
  readModelChainFallbacks,
  readModelChainPrimary,
  validateModelChain,
  type ModelChainEntry,
} from "../../lib/agents/model-chain.ts";
import { createAgentModelOptions } from "../../lib/agents/model-options.ts";
import { thinkingLevelLabel } from "../../lib/chat/thinking-level-label.ts";
import { t } from "../../lib/reactive/i18n.ts";

type ThinkingLevelOption = { id: string; label?: string };
type ModelOption = { value: string; label: string; provider?: string; disabled?: boolean };

export type ModelChainRowsProps = {
  configForm: Record<string, unknown> | null;
  agentId: string;
  modelCatalog?: ModelCatalogEntry[];
  thinkingLevels?: readonly ThinkingLevelOption[];
  effectivePrimary: string | null;
  selectedPrimary: string | null;
  primaryLabel: string;
  primaryModelOptions: readonly ModelOption[];
  disabled: boolean;
  onModelChainChange: (
    agentId: string,
    chain: { primary: ModelChainEntry; fallbacks: ModelChainEntry[] },
  ) => void;
  onModelCatalogOpen?: () => void;
};

/**
 * Primary row plus the ordered fallback-chain editor for one agent. Row zero is the
 * primary; the list shows the agent's own chain and falls back to the inherited one,
 * so an edit materializes inherited refs into the agent like the previous control.
 */
export function ModelChainRows(props: ModelChainRowsProps) {
  const config = createMemo(() => resolveAgentConfig(props.configForm, props.agentId));
  const authoredPrimary = createMemo(() => readModelChainPrimary(config().entry?.model));
  const ownFallbacks = createMemo(() => readModelChainFallbacks(config().entry?.model));
  const ownsFallbacks = createMemo(() => {
    const raw = config().entry?.model;
    return Boolean(raw && typeof raw === "object" && Object.hasOwn(raw, "fallbacks"));
  });
  // An agent-owned primary is strict; only an inherited primary can use the global fallback
  // chain, matching the Gateway's model routing.
  const inheritedFallbacks = createMemo(
    () =>
      resolveModelFallbacks(config().entry?.model) ??
      (resolveModelPrimary(config().entry?.model)
        ? []
        : resolveModelFallbacks(config().defaults?.model)) ??
      [],
  );
  const chainFallbacks = createMemo(() =>
    ownsFallbacks() ? ownFallbacks() : inheritedFallbacks().map(modelChainEntryFromRef),
  );
  // The effective primary identifies the chain's first candidate, authored or inherited.
  const chainPrimary = createMemo<ModelChainEntry>(() => {
    if (authoredPrimary().model.trim()) {
      return authoredPrimary();
    }
    return props.effectivePrimary
      ? modelChainEntryFromRef(props.effectivePrimary)
      : authoredPrimary();
  });
  const authProfileKeys = createMemo(() => {
    const auth = props.configForm?.auth;
    const profiles =
      auth && typeof auth === "object" ? (auth as { profiles?: unknown }).profiles : null;
    if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) {
      return [] as string[];
    }
    return Object.keys(profiles as Record<string, unknown>);
  });
  const profileOptions = createMemo(() => [
    { value: "", label: t("agents.overview.chainProfileDefault") },
    ...authProfileKeys().map((key) => ({ value: key, label: key })),
  ]);
  const chainIssues = createMemo(() =>
    validateModelChain([chainPrimary(), ...chainFallbacks()], new Set(authProfileKeys())),
  );
  const fallbackIssues = createMemo(() => chainIssues().slice(1));
  const usedChainKeys = createMemo(() => {
    const keys = new Set<string>();
    for (const entry of [chainPrimary(), ...chainFallbacks()]) {
      if (entry.model.trim()) {
        keys.add(modelChainEntryKey(entry));
      }
    }
    return keys;
  });
  // Reasoning options come from the model's catalog row, falling back to the agent's list.
  const chainThinkingOptions = (modelRef: string) => {
    const model = modelChainEntryFromRef(modelRef).model;
    if (!model) {
      return [];
    }
    const base = normalizeAgentModelRefForConfig(model);
    const row = props.modelCatalog?.find(
      (entry) => normalizeAgentModelRefForConfig(`${entry.provider}/${entry.id}`) === base,
    );
    const levels = row?.thinkingLevels ?? props.thinkingLevels ?? [];
    if (levels.length === 0) {
      return [];
    }
    return [
      { value: "", label: t("agents.overview.inheritDefault") },
      ...levels.map((level) => ({
        value: level.id,
        label: thinkingLevelLabel(t, level.id, level.label),
      })),
    ];
  };
  // A row hides every ref already used by another entry, but never the primary model:
  // the same model on a second account is a wanted chain entry.
  const fallbackModelOptions = (index: number) => {
    const current = chainFallbacks()[index];
    const currentKey = current ? modelChainEntryKey(current) : null;
    const used = usedChainKeys();
    return createAgentModelOptions(props.configForm, props.modelCatalog, props.agentId).options.filter(
      (option) => {
        const key = modelChainEntryKey(modelChainEntryFromRef(option.value));
        return key === currentKey || !used.has(key);
      },
    );
  };
  // Primary writes keep the agent's own fallbacks; fallback writes keep the authored primary.
  const applyChain = (primary: ModelChainEntry, fallbacks: ModelChainEntry[]) =>
    props.onModelChainChange(props.agentId, { primary, fallbacks });
  const onPrimaryChainPatch = (patch: Partial<ModelChainEntry>) =>
    applyChain({ ...authoredPrimary(), ...patch }, ownFallbacks());
  const onFallbackCommit = (index: number, patch: Partial<ModelChainEntry>) =>
    applyChain(
      authoredPrimary(),
      chainFallbacks().map((entry, position) =>
        position === index ? { ...entry, ...patch } : entry,
      ),
    );
  const onFallbackMove = (index: number, delta: -1 | 1) => {
    // Moving the top fallback up promotes it across the primary boundary.
    if (delta === -1 && index === 0) {
      const next = [...chainFallbacks()];
      const [promoted] = next.splice(0, 1);
      if (!promoted) {
        return;
      }
      const currentPrimary = authoredPrimary();
      const demoted = currentPrimary.model.trim() ? [currentPrimary, ...next] : next;
      applyChain(promoted, demoted);
      return;
    }
    const next = [...chainFallbacks()];
    const target = index + delta;
    const [moved] = target >= 0 && target < next.length ? next.splice(index, 1) : [];
    if (!moved) {
      return;
    }
    next.splice(target, 0, moved);
    applyChain(authoredPrimary(), next);
  };
  const onFallbackRemove = (index: number) =>
    applyChain(
      authoredPrimary(),
      chainFallbacks().filter((_, position) => position !== index),
    );
  const onFallbackAdd = (entry: ModelChainEntry) =>
    applyChain(authoredPrimary(), [...chainFallbacks(), entry]);
  const primaryChainDisabled = () => props.disabled || !authoredPrimary().model.trim();

  return (
    <>
      <SettingsRow
        title={props.primaryLabel}
        control={
          <div class="model-chain model-chain--primary">
            <ModelPicker
              label={props.primaryLabel}
              title={props.effectivePrimary ?? undefined}
              value={props.selectedPrimary ?? ""}
              options={props.primaryModelOptions}
              disabled={props.disabled}
              onChange={(value) => onPrimaryChainPatch({ model: value })}
              onOpen={props.onModelCatalogOpen}
            />
            <SettingsSelect
              class="model-chain__profile"
              aria-label={t("agents.overview.chainProfile")}
              value={authoredPrimary().profile}
              options={profileOptions()}
              disabled={primaryChainDisabled()}
              onChange={(event) => onPrimaryChainPatch({ profile: event.currentTarget.value })}
            />
            <Show when={chainThinkingOptions(authoredPrimary().model).length > 0}>
              <SettingsSelect
                class="model-chain__thinking"
                aria-label={t("agents.overview.chainThinking")}
                value={authoredPrimary().thinking}
                options={chainThinkingOptions(authoredPrimary().model)}
                disabled={primaryChainDisabled()}
                onChange={(event) => onPrimaryChainPatch({ thinking: event.currentTarget.value })}
              />
            </Show>
            <Show when={chainIssues()[0]}>
              {(issue) => (
                <p class="model-chain__error" role="alert">
                  {chainIssueLabel(issue())}
                </p>
              )}
            </Show>
          </div>
        }
      />
      <SettingsRow
        title={t("agents.overview.fallbacks")}
        control={
          <ModelChainFallbacks
            entries={chainFallbacks()}
            issues={fallbackIssues()}
            modelOptions={fallbackModelOptions}
            profileOptions={profileOptions()}
            thinkingOptions={chainThinkingOptions}
            disabled={props.disabled}
            onCommit={onFallbackCommit}
            onMove={onFallbackMove}
            onRemove={onFallbackRemove}
            onAdd={onFallbackAdd}
            onOpen={props.onModelCatalogOpen}
          />
        }
      />
    </>
  );
}
