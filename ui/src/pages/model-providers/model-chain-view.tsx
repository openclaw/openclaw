import { createMemo } from "solid-js";
import { normalizeAgentModelRefForConfig } from "../../../../src/config/model-input.js";
import type { ModelAuthStatusResult, ModelCatalogEntry } from "../../api/types.ts";
import { ModelChainFallbacks } from "../../components/solid/model-chain-editor.tsx";
import type { ModelPickerOption } from "../../components/solid/model-picker.tsx";
import {
  modelChainEntryFromRef,
  modelChainEntryKey,
  validateModelChain,
  type ModelChainEntry,
} from "../../lib/agents/model-chain.ts";
import { thinkingLevelLabel } from "../../lib/chat/thinking-level-label.ts";
import { t } from "../../lib/reactive/i18n.ts";

export type DefaultModelChainEditorProps = {
  /** The chat primary ref; it may carry a trailing `@provider:profile`. */
  primary: string;
  /** Authored reasoning level of the chat primary entry, or "" to inherit. */
  primaryThinking: string;
  /** The ordered fallback entries currently authored for the chat model. */
  fallbacks: readonly ModelChainEntry[];
  /** Plain model refs selectable as a chain entry. */
  options: readonly ModelPickerOption[];
  authStatus?: ModelAuthStatusResult | null;
  models: readonly ModelCatalogEntry[];
  /** Catalog reasoning levels of the primary model, used when a row has none of its own. */
  thinkingLevels?: ModelCatalogEntry["thinkingLevels"];
  disabled: boolean;
  onChange: (entries: ModelChainEntry[]) => void;
  onOpen?: () => void;
};

/**
 * Ordered fallback-chain editor for the global chat model setting. It reuses the shared
 * chain control so the list has no fixed cap and every entry keeps its own auth profile
 * and reasoning level — the same shape the per-agent editor writes.
 */
export function DefaultModelChainEditor(props: DefaultModelChainEditorProps) {
  const knownProfiles = createMemo(() => {
    const ids = new Set<string>();
    for (const provider of props.authStatus?.providers ?? []) {
      for (const profile of provider.profiles) {
        if (profile.profileId) {
          ids.add(profile.profileId);
        }
      }
      for (const id of provider.profileOrder ?? []) {
        ids.add(id);
      }
    }
    return ids;
  });
  const profileOptions = createMemo(() => [
    { value: "", label: t("agents.overview.chainProfileDefault") },
    ...[...knownProfiles()].map((key) => ({ value: key, label: key })),
  ]);
  const primaryEntry = createMemo<ModelChainEntry>(() => ({
    ...modelChainEntryFromRef(props.primary),
    thinking: props.primaryThinking,
  }));
  const entries = createMemo(() => props.fallbacks);
  // The primary shares the duplicate check; only fallback rows render their own issue.
  const issues = createMemo(() =>
    validateModelChain([primaryEntry(), ...entries()], knownProfiles()).slice(1),
  );
  const usedKeys = createMemo(() => {
    const keys = new Set<string>();
    for (const entry of [primaryEntry(), ...entries()]) {
      if (entry.model.trim()) {
        keys.add(modelChainEntryKey(entry));
      }
    }
    return keys;
  });
  // A row hides every ref another entry already uses, but never its own selection, so the
  // same model on a second account stays authorable.
  const modelOptions = (index: number): ModelPickerOption[] => {
    const current = entries()[index];
    const currentKey = current ? modelChainEntryKey(current) : null;
    const used = usedKeys();
    return props.options.filter((option) => {
      const key = modelChainEntryKey(modelChainEntryFromRef(option.value));
      return key === currentKey || !used.has(key);
    });
  };
  const thinkingOptions = (modelRef: string) => {
    const model = modelChainEntryFromRef(modelRef).model;
    if (!model) {
      return [];
    }
    const base = normalizeAgentModelRefForConfig(model);
    const row = props.models.find(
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
  const apply = (next: readonly ModelChainEntry[]) => props.onChange([...next]);
  const commitEntry = (index: number, patch: Partial<ModelChainEntry>) => {
    const next = [...entries()];
    const current = next[index];
    if (!current) {
      return;
    }
    next[index] = { ...current, ...patch };
    apply(next);
  };
  return (
    <ModelChainFallbacks
      entries={entries()}
      issues={issues()}
      modelOptions={modelOptions}
      profileOptions={profileOptions()}
      thinkingOptions={thinkingOptions}
      disabled={props.disabled}
      onCommit={commitEntry}
      onMove={(index, delta) => {
        const next = [...entries()];
        const target = index + delta;
        if (target < 0 || target >= next.length) {
          return;
        }
        const [moved] = next.splice(index, 1);
        if (!moved) {
          return;
        }
        next.splice(target, 0, moved);
        apply(next);
      }}
      onRemove={(index) => apply(entries().filter((_, position) => position !== index))}
      onAdd={(entry) => apply([...entries(), entry])}
      onOpen={props.onOpen}
    />
  );
}
