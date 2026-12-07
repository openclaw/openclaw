import { createSignal, For, Show } from "solid-js";
import {
  emptyModelChainEntry,
  type ModelChainEntry,
  type ModelChainIssue,
} from "../../lib/agents/model-chain.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { ModelPicker } from "./model-picker.tsx";
import { SettingsSelect } from "./settings-select.tsx";

type Option = { value: string; label: string; provider?: string; disabled?: boolean };

const ISSUE_KEYS: Record<ModelChainIssue, string> = {
  duplicate: "agents.overview.chainErrorDuplicate",
  unknownProfile: "agents.overview.chainErrorUnknownProfile",
  profileProviderMismatch: "agents.overview.chainErrorProfileProviderMismatch",
  profileWithoutModel: "agents.overview.chainErrorProfileWithoutModel",
  thinkingWithoutModel: "agents.overview.chainErrorThinkingWithoutModel",
};

export function chainIssueLabel(issue: ModelChainIssue): string {
  return t(ISSUE_KEYS[issue]);
}

/**
 * Ordered fallback-list editor: per-entry model, auth profile and reasoning level.
 *
 * The list renders the committed entries plus one component-local pending row so an
 * "add" never persists an empty model ref. A pending row becomes committed only once
 * the user picks a model; removing it cancels the add.
 */
export function ModelChainFallbacks(props: {
  entries: readonly ModelChainEntry[];
  /** One issue per committed entry, aligned with `entries`. */
  issues: readonly (ModelChainIssue | null)[];
  /** Model options for one row; the caller hides the primary and already-used refs. */
  modelOptions: (index: number) => Option[];
  profileOptions: readonly Option[];
  /** Reasoning options for one model ref; an empty list hides the control. */
  thinkingOptions: (modelRef: string) => readonly Option[];
  disabled?: boolean;
  onCommit: (index: number, patch: Partial<ModelChainEntry>) => void;
  onMove: (index: number, delta: -1 | 1) => void;
  onRemove: (index: number) => void;
  onAdd: (entry: ModelChainEntry) => void;
  onOpen?: () => void;
}) {
  const [pending, setPending] = createSignal<ModelChainEntry | null>(null);
  const blocked = () => props.disabled || props.issues.some((issue) => issue !== null);
  const canMove = (index: number, delta: -1 | 1) =>
    !blocked() && (delta === -1 ? index >= 0 : index + delta < props.entries.length);
  const startAdd = () => {
    if (!blocked() && !pending()) {
      setPending(emptyModelChainEntry());
    }
  };
  const commitPending = (entry: ModelChainEntry) => {
    if (!entry.model.trim()) {
      return;
    }
    props.onAdd(entry);
    setPending(null);
  };
  return (
    <div class="model-chain">
      <For each={props.entries}>
        {(entry, index) => (
          <div class="model-chain__row">
            <div class="model-chain__fields">
              <ModelPicker
                label={t("agents.overview.fallbacks")}
                title={entry.model || undefined}
                value={entry.model}
                options={props.modelOptions(index())}
                disabled={props.disabled}
                custom={{ label: t("agents.overview.chainCustomRef"), commit: "change" }}
                onChange={(value) => props.onCommit(index(), { model: value })}
                onOpen={props.onOpen}
              />
              <SettingsSelect
                class="model-chain__profile"
                aria-label={t("agents.overview.chainProfile")}
                value={entry.profile}
                options={props.profileOptions}
                disabled={props.disabled}
                onChange={(event) =>
                  props.onCommit(index(), { profile: event.currentTarget.value })
                }
              />
              <Show when={props.thinkingOptions(entry.model).length > 0}>
                <SettingsSelect
                  class="model-chain__thinking"
                  aria-label={t("agents.overview.chainThinking")}
                  value={entry.thinking}
                  options={props.thinkingOptions(entry.model)}
                  disabled={props.disabled}
                  onChange={(event) =>
                    props.onCommit(index(), { thinking: event.currentTarget.value })
                  }
                />
              </Show>
            </div>
            <div class="model-chain__actions">
              <button
                type="button"
                class="btn btn--sm"
                aria-label={t("agents.overview.chainMoveUp")}
                disabled={!canMove(index(), -1)}
                onClick={() => props.onMove(index(), -1)}
              >
                ↑
              </button>
              <button
                type="button"
                class="btn btn--sm"
                aria-label={t("agents.overview.chainMoveDown")}
                disabled={!canMove(index(), 1)}
                onClick={() => props.onMove(index(), 1)}
              >
                ↓
              </button>
              <button
                type="button"
                class="btn btn--sm"
                aria-label={t("agents.overview.chainRemove")}
                disabled={props.disabled}
                onClick={() => props.onRemove(index())}
              >
                ✕
              </button>
            </div>
            <Show when={props.issues[index()]}>
              {(issue) => (
                <p class="model-chain__error" role="alert">
                  {chainIssueLabel(issue())}
                </p>
              )}
            </Show>
          </div>
        )}
      </For>
      <Show when={pending()}>
        {(entry) => (
          <div class="model-chain__row model-chain__row--pending">
            <div class="model-chain__fields">
              <ModelPicker
                label={t("agents.overview.fallbacks")}
                title={entry().model || undefined}
                value={entry().model}
                options={props.modelOptions(props.entries.length)}
                disabled={props.disabled}
                custom={{ label: t("agents.overview.chainCustomRef"), commit: "change" }}
                onChange={(value) => commitPending({ ...entry(), model: value })}
                onOpen={props.onOpen}
              />
            </div>
            <div class="model-chain__actions">
              <button
                type="button"
                class="btn btn--sm"
                aria-label={t("agents.overview.chainRemove")}
                onClick={() => setPending(null)}
              >
                ✕
              </button>
            </div>
          </div>
        )}
      </Show>
      <button
        type="button"
        class="btn btn--sm model-chain__add"
        disabled={blocked() || pending() !== null}
        onClick={startAdd}
      >
        {t("agents.overview.addFallback")}
      </button>
    </div>
  );
}
