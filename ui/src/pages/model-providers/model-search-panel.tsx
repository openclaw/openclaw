import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { SettingsRow } from "../../components/solid/settings-ui.tsx";
import { formatNumber, formatRelativeTimestamp, formatResourceBytes } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import {
  MODEL_SEARCH_MAX_QUERY_LENGTH,
  modelFitTier,
  modelSearchOperations,
  type ModelFitTier,
  type ModelSearchFailure,
  type ModelSearchRow,
} from "./model-search.ts";

const FIT_LABEL_KEY = {
  comfortable: "modelProviders.pull.search.fitComfortable",
  tight: "modelProviders.pull.search.fitTight",
  high: "modelProviders.pull.search.fitHighUse",
} as const satisfies Record<ModelFitTier, string>;

const FAILURE_KEY = {
  unsupported: "modelProviders.pull.search.unsupported",
  keyRequired: "modelProviders.pull.search.keyRequired",
  keyRejected: "modelProviders.pull.search.keyRejected",
  unreachable: "modelProviders.pull.search.unreachable",
  timeout: "modelProviders.pull.search.timeout",
  registry: "modelProviders.pull.search.registry",
  unexpected: "modelProviders.pull.unexpectedReply",
} as const;

function failureText(failure: ModelSearchFailure) {
  return failure.kind === "message"
    ? t("modelProviders.pull.search.failed", { reason: failure.message })
    : t(FAILURE_KEY[failure.kind]);
}

function registryLabel(row: ModelSearchRow) {
  if (row.registry === "docker") {
    return t("modelProviders.pull.search.registryDocker");
  }
  return row.registry === "huggingface" ? t("modelProviders.pull.search.registryHuggingFace") : "";
}

function statsOf(row: ModelSearchRow) {
  const stats: string[] = [];
  if (row.pulls !== undefined) {
    stats.push(
      t("modelProviders.pull.search.pulls", {
        count: formatNumber(row.pulls, { notation: "compact" }),
      }),
    );
  }
  if (row.likes !== undefined) {
    stats.push(
      t("modelProviders.pull.search.likes", {
        count: formatNumber(row.likes, { notation: "compact" }),
      }),
    );
  }
  const updated = row.updated === undefined ? Number.NaN : Date.parse(row.updated);
  if (Number.isFinite(updated)) {
    stats.push(t("modelProviders.pull.search.updated", { time: formatRelativeTimestamp(updated) }));
  }
  return stats;
}

function fitOf(row: ModelSearchRow) {
  const tier = modelFitTier(row.fit);
  const size = row.size === undefined ? undefined : formatResourceBytes(row.size);
  let text = "";
  if (size !== undefined && row.fit !== undefined) {
    text = t("modelProviders.pull.search.sizeFit", { size, percent: String(row.fit) });
  } else if (size !== undefined) {
    text = t("modelProviders.pull.search.sizeOnly", { size });
  }
  return {
    tier,
    text,
    label: tier ? t(FIT_LABEL_KEY[tier]) : t("modelProviders.pull.search.fitUnknown"),
  };
}

export function createModelSearchPanel(gateway: ApplicationGateway) {
  const owner = modelSearchOperations(gateway);
  const view = projectOwner(owner, (source) => source.state);
  const state = () => view.read();
  return function ModelSearchPanel(props: {
    agentId: string;
    selected: string;
    disabled: boolean;
    onSelect: (model: string) => void;
  }) {
    owner.useAgent(() => props.agentId);
    onSettled(() => () => owner.close());
    let input: HTMLInputElement | undefined;
    let list: HTMLUListElement | undefined;
    const [active, setActive] = createSignal(0);
    const tabbable = createMemo(() => Math.max(0, Math.min(active(), state().rows.length - 1)));
    const rowButtons = () =>
      Array.from(list?.isConnected ? list.children : []).flatMap((item) =>
        item.firstElementChild instanceof HTMLButtonElement ? [item.firstElementChild] : [],
      );
    const focusRow = (index: number) => {
      const rows = rowButtons();
      const next = Math.max(0, Math.min(index, rows.length - 1));
      setActive(next);
      rows[next]?.focus();
    };
    const retryLabel = () =>
      state().query.trim()
        ? t("modelProviders.pull.search.retry", { query: state().query.trim() })
        : t("modelProviders.pull.search.retryPopular");
    const stale = () => state().phase === "loading" && state().rows.length > 0;
    let body: HTMLDivElement | undefined;
    const heldFocus = () => {
      const focused = document.activeElement;
      if (!(focused instanceof HTMLElement) || !body?.contains(focused)) {
        return undefined;
      }
      return { model: list?.contains(focused) ? focused.dataset.model : undefined };
    };
    const returnFocus = (held: ReturnType<typeof heldFocus>) => {
      if (held === undefined) {
        return;
      }
      const index =
        held.model === undefined
          ? -1
          : rowButtons().findIndex((row) => row.dataset.model === held.model);
      if (index >= 0 && !rowButtons()[index]?.disabled) {
        focusRow(index);
      } else if (input && !input.disabled) {
        input.focus();
      }
    };
    const outcome = () => {
      const current = state();
      if (current.rows.length > 0) {
        return `list:${current.resultSet}`;
      }
      return current.phase === "ready" || current.phase === "error" ? current.phase : "none";
    };
    return (
      <SettingsRow
        info
        stacked
        title={t("modelProviders.pull.search.title")}
        description={t("modelProviders.pull.search.description")}
        control={
          <div class="model-search">
            <label class="field">
              <input
                ref={(element) => {
                  input = element;
                }}
                type="search"
                aria-label={t("modelProviders.pull.search.inputLabel")}
                placeholder={t("modelProviders.pull.search.placeholder")}
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                maxlength={MODEL_SEARCH_MAX_QUERY_LENGTH}
                value={state().query}
                disabled={props.disabled}
                onFocus={() => owner.open()}
                onInput={(event) => owner.setQuery(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown" && state().rows.length > 0) {
                    event.preventDefault();
                    focusRow(0);
                  }
                }}
              />
            </label>
            <div
              class="model-search__region"
              aria-busy={state().phase === "loading" ? "true" : "false"}
            >
              <div
                class="model-search__status"
                role="status"
                title={
                  state().phase === "ready" && state().rows.length === 0 && state().loadedQuery
                    ? state().loadedQuery
                    : undefined
                }
              >
                <Show when={state().phase === "idle"}>{t("modelProviders.pull.search.hint")}</Show>
                <Show when={state().phase === "loading"}>
                  {t("modelProviders.pull.search.loading")}
                </Show>
                <Show when={state().phase === "ready" && state().rows.length > 0}>
                  {state().loadedQuery
                    ? t("modelProviders.pull.search.results", {
                        count: String(state().rows.length),
                      })
                    : t("modelProviders.pull.search.popular")}
                </Show>
                <Show when={state().phase === "ready" && state().rows.length === 0}>
                  {state().loadedQuery
                    ? t("modelProviders.pull.search.empty")
                    : t("modelProviders.pull.search.emptyPopular")}
                </Show>
              </div>
              <div
                class="model-search__body"
                ref={(element) => {
                  body = element;
                }}
              >
                <For each={[outcome()]}>
                  {(shown) => {
                    const held = heldFocus();
                    onSettled(() => returnFocus(held));
                    return (
                      <>
                        <Show when={shown === "ready"}>
                          <p class="model-search__empty">
                            {t("modelProviders.pull.search.emptyHint")}
                          </p>
                        </Show>
                        <Show when={shown === "error" ? state().failure : null}>
                          {(failure) => (
                            <InlineAlert
                              tone="danger"
                              action={
                                <button
                                  type="button"
                                  class="btn btn--sm"
                                  aria-label={retryLabel()}
                                  disabled={props.disabled}
                                  onClick={() => owner.retry()}
                                >
                                  {t("common.retry")}
                                </button>
                              }
                            >
                              {failureText(failure())}
                            </InlineAlert>
                          )}
                        </Show>
                        <Show when={shown.startsWith("list:")}>
                          <ul
                            class="model-search__list"
                            data-stale={stale() ? "true" : "false"}
                            aria-label={t("modelProviders.pull.search.resultsLabel")}
                            ref={(element) => {
                              list = element;
                            }}
                            onKeyDown={(event) => {
                              const rows = rowButtons();
                              const current = rows.findIndex(
                                (row) => row === document.activeElement,
                              );
                              if (event.key === "ArrowDown") {
                                event.preventDefault();
                                focusRow(current + 1);
                              } else if (event.key === "ArrowUp") {
                                event.preventDefault();
                                if (current <= 0) {
                                  input?.focus();
                                } else {
                                  focusRow(current - 1);
                                }
                              } else if (event.key === "Home") {
                                event.preventDefault();
                                focusRow(0);
                              } else if (event.key === "End") {
                                event.preventDefault();
                                focusRow(rows.length - 1);
                              }
                            }}
                          >
                            <For each={state().rows} keyed={(row) => row.name}>
                              {(row, index) => {
                                const stats = () => statsOf(row());
                                const fit = () => fitOf(row());
                                const details = () =>
                                  [registryLabel(row()), ...stats(), fit().text, fit().label]
                                    .filter(Boolean)
                                    .join(", ");
                                return (
                                  <li>
                                    <button
                                      type="button"
                                      class="model-search__row"
                                      data-model={row().name}
                                      aria-label={t("modelProviders.pull.search.select", {
                                        name: row().name,
                                        details: details(),
                                      })}
                                      aria-pressed={
                                        props.selected.trim() === row().name ? "true" : "false"
                                      }
                                      tabindex={index() === tabbable() ? 0 : -1}
                                      disabled={props.disabled}
                                      onFocus={() => setActive(index())}
                                      onClick={() => props.onSelect(row().name)}
                                    >
                                      <span class="model-search__name">{row().name}</span>
                                      <span class="model-search__meta">
                                        {[registryLabel(row()), ...stats()]
                                          .filter(Boolean)
                                          .join(" · ")}
                                      </span>
                                      <span
                                        class="model-search__fit"
                                        data-fit={fit().tier ?? "unknown"}
                                        title={fit().label}
                                      >
                                        {fit().text || "–"}
                                      </span>
                                    </button>
                                  </li>
                                );
                              }}
                            </For>
                          </ul>
                        </Show>
                      </>
                    );
                  }}
                </For>
              </div>
            </div>
          </div>
        }
      />
    );
  };
}
