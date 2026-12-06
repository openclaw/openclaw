import type { SystemChangeEntry } from "@openclaw/gateway-protocol";
import { createMemo, For, isPending, latest, Show } from "solid-js";
import { RetryAction, SettingsLoadingSkeleton } from "../../components/solid/settings-ui.tsx";
import { formatUiError } from "../../lib/format-error.ts";
import { formatRelativeTimestamp } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import "../../styles/settings.css";

const CHANGE_SOURCE_LABELS = {
  "system-agent": "custodian.history.sources.systemAgent",
  doctor: "custodian.history.sources.doctor",
  "config-rpc": "custodian.history.sources.settings",
  external: "custodian.history.sources.manualEdit",
  cli: "custodian.history.sources.cli",
  "plugin-install": "custodian.history.sources.pluginInstall",
  unknown: "custodian.history.sources.unknown",
} satisfies Record<SystemChangeEntry["source"], string>;

function HistoryCard(props: { entry: SystemChangeEntry }) {
  return (
    <article class={["custodian__change-card", { "is-invalid": props.entry.invalid }]}>
      <div class="custodian__change-meta">
        <span class="custodian__change-source">{t(CHANGE_SOURCE_LABELS[props.entry.source])}</span>
        <time datetime={new Date(props.entry.at).toISOString()}>
          {formatRelativeTimestamp(props.entry.at)}
        </time>
      </div>
      <div class="custodian__change-summary">{props.entry.summary}</div>
      <Show when={props.entry.invalid}>
        <div class="custodian__change-warning">{t("custodian.history.invalidEdit")}</div>
      </Show>
      <Show when={props.entry.opaqueChange}>
        <div class="custodian__change-note">{t("custodian.history.opaqueChange")}</div>
      </Show>
      <Show when={props.entry.changedPaths?.length}>
        <details class="custodian__change-paths">
          <summary>
            {t("custodian.history.changedPaths", {
              count: String(props.entry.changedPaths?.length),
            })}
          </summary>
          <ul>
            <For each={props.entry.changedPaths}>
              {(path) => (
                <li>
                  <code>{path}</code>
                </li>
              )}
            </For>
          </ul>
        </details>
      </Show>
    </article>
  );
}

export type HistorySnapshot = {
  entries: SystemChangeEntry[];
  error: string | null;
  loaded: boolean;
  nextCursor: string | null;
};

export function CustodianChangeHistory(props: {
  request: { reset: boolean; result: Promise<HistorySnapshot> } | null;
  previous: HistorySnapshot;
  canLoad: boolean;
  onLoad: (reset: boolean) => void;
}) {
  const read = createMemo(() => props.request?.result ?? props.previous, {
    loadingValue: undefined,
  });
  const snapshot = () => latest(read) ?? props.previous;
  const pending = () => latest(read) === undefined || isPending(read);
  const initialLoading = () =>
    pending() && !snapshot().entries.length && (!snapshot().loaded || Boolean(snapshot().error));
  return (
    <section
      class="custodian__history"
      aria-label={t("custodian.history.title")}
      aria-busy={pending() ? "true" : "false"}
    >
      <div class="custodian__history-heading">
        <strong>{t("custodian.history.title")}</strong>
        <span>{t("custodian.history.description")}</span>
      </div>
      <Show when={!pending() && snapshot().error}>
        {(error) => (
          <div class="custodian__history-error" role="alert">
            <span>{formatUiError(error())}</span>
            <RetryAction
              type="button"
              disabled={!props.canLoad}
              onRetry={() => props.onLoad(true)}
            />
          </div>
        )}
      </Show>
      <Show
        when={initialLoading()}
        fallback={
          <div class="custodian__change-list">
            <For each={snapshot().entries} keyed={(entry) => entry.id}>
              {(entry) => <HistoryCard entry={entry()} />}
            </For>
            <Show when={snapshot().loaded && !snapshot().entries.length && !snapshot().error}>
              <div class="custodian__history-state" role="status">
                {t("custodian.history.empty")}
              </div>
            </Show>
          </div>
        }
      >
        <SettingsLoadingSkeleton label={t("custodian.history.loading")} />
      </Show>
      <Show when={snapshot().nextCursor}>
        <button
          class="btn btn--ghost custodian__history-more"
          type="button"
          disabled={pending() || !props.canLoad}
          onClick={() => props.onLoad(false)}
        >
          {t(
            pending() && props.request?.reset === false
              ? "custodian.history.loadingMore"
              : "custodian.history.loadMore",
          )}
        </button>
      </Show>
    </section>
  );
}
