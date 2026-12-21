import { createMemo, For, Show } from "solid-js";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { formatNumber, formatResourceBytes } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createModelSearch, fitTier, type ModelSearchRow } from "./model-search.ts";

function popularityLabel(row: ModelSearchRow) {
  const source = row.name.startsWith("docker.io/")
    ? t("modelProviders.pull.searchDockerHub")
    : row.name.startsWith("hf.co/")
      ? t("modelProviders.pull.searchHuggingFace")
      : undefined;
  const pulls =
    row.pulls === undefined
      ? undefined
      : t("modelProviders.pull.searchPulls", {
          count: formatNumber(row.pulls, { notation: "compact" }),
        });
  return [source, pulls].filter((part) => part !== undefined).join(" · ");
}

function memoryLabel(row: ModelSearchRow) {
  const size = row.size === undefined ? undefined : formatResourceBytes(row.size);
  const fit =
    row.fit === undefined
      ? undefined
      : t("modelProviders.pull.searchFit", { percent: String(row.fit) });
  return [size, fit].filter((part) => part !== undefined).join(", ");
}

export function ModelSearch(props: {
  gateway: ApplicationGateway;
  disabled: boolean;
  onSelect: (name: string) => void;
}) {
  const search = createModelSearch(() => props.gateway);
  const state = () => search.state();
  const listed = createMemo((shown?: boolean) =>
    state().phase === "loading" ? shown === true : state().rows.length > 0,
  );
  return (
    <div class="model-pull-search">
      <label class="field">
        <input
          type="search"
          aria-label={t("modelProviders.pull.search")}
          placeholder={t("modelProviders.pull.searchPlaceholder")}
          autocomplete="off"
          spellcheck="false"
          disabled={props.disabled}
          onInput={(event) => search.setQuery(event.currentTarget.value)}
        />
      </label>
      <Show when={state().phase === "loading" && !listed()}>
        <div class="model-pull-search__note muted" role="status">
          {t("modelProviders.pull.searching")}
        </div>
      </Show>
      <Show when={state().phase === "ready" && !state().rows.length}>
        <div class="model-pull-search__note muted" role="status">
          {t("modelProviders.pull.searchEmpty")}
        </div>
      </Show>
      <Show when={state().phase === "error"}>
        <div class="model-pull-search__note muted" role="alert">
          <span>{state().message}</span>
          <button
            type="button"
            class="btn btn--sm"
            disabled={props.disabled}
            onClick={() => search.retry()}
          >
            {t("modelProviders.pull.searchRetry")}
          </button>
        </div>
      </Show>
      <Show when={listed()}>
        <div class="model-pull-search__results">
          <Show when={state().phase === "loading"}>
            <div class="model-pull-search__note muted" role="status">
              {t("modelProviders.pull.searching")}
            </div>
          </Show>
          <For each={state().rows}>
            {(row) => (
              <button
                type="button"
                class="model-pull-search__row"
                disabled={props.disabled}
                onClick={() => props.onSelect(row.name)}
              >
                <span>{row.name}</span>
                <span class="model-pull-search__meta muted">
                  <span>{popularityLabel(row)}</span>
                  <span data-fit={fitTier(row.fit)}>{memoryLabel(row)}</span>
                </span>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
