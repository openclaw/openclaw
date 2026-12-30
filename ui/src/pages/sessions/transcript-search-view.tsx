import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { createDeferred } from "@solidjs/signals";
import {
  createMemo,
  createSignal,
  Errored,
  For,
  isPending,
  Loading,
  onSettled,
  Show,
} from "solid-js";
import type { ApplicationNavigationOptions } from "../../app/context.ts";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { RetryAction } from "../../components/solid/settings-ui.tsx";
import { registerSessionOrganizationEnglish } from "../../i18n/locales/en-session-organization.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { formatMs, formatRelativeTimestamp } from "../../lib/format.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { messageSearchDestination } from "../../lib/sessions/message-search-destination.ts";
import {
  TRANSCRIPT_SEARCH_QUERY_MAX_LENGTH,
  type TranscriptSearchState,
} from "./transcript-search.ts";

registerSessionOrganizationEnglish();

export type TranscriptSearchProps = TranscriptSearchState & {
  transcriptSearchAvailable: boolean;
  phoneLayout?: boolean;
  onTranscriptSearchChange: (query: string) => void;
  onTranscriptSearch: () => void;
  onClearTranscriptSearch: () => void;
};

type TranscriptSearchViewProps = TranscriptSearchProps & {
  basePath: string;
  agentId: string;
  mainKey?: string | null;
  onNavigateToMessage: (options: ApplicationNavigationOptions) => void;
};

export function TranscriptSearchForm(props: TranscriptSearchProps) {
  let input: HTMLInputElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  const [expanded, setExpanded] = createSignal(false);
  const query = createMemo(() => props.transcriptSearchQuery);
  const queryLength = createMemo(() => query().trim().length);
  const tooLong = () => queryLength() > TRANSCRIPT_SEARCH_QUERY_MAX_LENGTH;
  const search = createDeferred(() => props.transcriptSearch, { loadingValue: null });
  const loading = () => isPending(search);
  return (
    <form
      class="sessions-transcript-search__form"
      role="search"
      aria-label={t("sessionsView.transcriptSearchTitle")}
      onSubmit={(event: SubmitEvent) => {
        event.preventDefault();
        if (props.transcriptSearchAvailable && queryLength() > 0 && !tooLong() && !loading()) {
          props.onTranscriptSearch();
        } else {
          input?.focus({ preventScroll: true });
        }
      }}
    >
      <Show when={expanded()}>
        <div class="data-table-search sessions-transcript-search__input">
          <input
            ref={(element) => (input = element)}
            id="sessions-transcript-search-input"
            type="search"
            aria-invalid={tooLong() ? "true" : undefined}
            aria-describedby={tooLong() ? "sessions-transcript-search-length" : undefined}
            aria-label={t("sessionsView.transcriptSearchInputLabel")}
            placeholder={t("sessionsView.transcriptSearchPlaceholder")}
            value={query()}
            onInput={(event) => props.onTranscriptSearchChange(event.currentTarget.value)}
            onKeyDown={(event: KeyboardEvent) => {
              if (
                event.key === "Escape" &&
                !event.defaultPrevented &&
                !event.isComposing &&
                event.keyCode !== 229 &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.shiftKey
              ) {
                event.preventDefault();
                setExpanded(false);
                onSettled(() => trigger?.focus({ preventScroll: true }));
              }
            }}
          />
          <Show when={queryLength() > 0}>
            <button
              class="sessions-transcript-search__clear"
              type="button"
              aria-label={t("sessionsView.transcriptSearchClear")}
              onClick={() => {
                props.onClearTranscriptSearch();
                input?.focus({ preventScroll: true });
              }}
            >
              <Icon name="x" />
            </button>
          </Show>
        </div>
        <Show when={tooLong()}>
          <span id="sessions-transcript-search-length" role="status">
            {queryLength()} / {TRANSCRIPT_SEARCH_QUERY_MAX_LENGTH}
          </span>
        </Show>
      </Show>
      <IconButton
        ref={(element: HTMLButtonElement) => (trigger = element)}
        class="sessions-toolbar__icon sessions-transcript-search__trigger"
        type="submit"
        icon={props.phoneLayout ? "textSearch" : "search"}
        label={
          props.transcriptSearchAvailable
            ? t("sessionsView.transcriptSearchTitle")
            : t("sessionsView.transcriptSearchUnavailable")
        }
        aria-controls="sessions-transcript-search-input"
        aria-expanded={expanded() ? "true" : "false"}
        disabled={!props.transcriptSearchAvailable || (expanded() && loading())}
        onClick={(event: MouseEvent) => {
          if (!expanded()) {
            event.preventDefault();
            setExpanded(true);
            onSettled(() => input?.focus({ preventScroll: true }));
          }
        }}
      />
    </form>
  );
}

export function TranscriptSearchResults(props: TranscriptSearchViewProps) {
  return (
    <section
      class="sessions-transcript-search"
      aria-label={t("sessionsView.transcriptSearchTitle")}
    >
      <Errored
        fallback={(error, reset) => (
          <div class="sessions-transcript-search__status" aria-live="polite" aria-busy="false">
            <div class="sessions-transcript-search__notice sessions-transcript-search__notice--danger">
              <span>
                {t("sessionsView.transcriptSearchError")}: {formatUiError(error())}
              </span>
              <RetryAction
                type="button"
                label={t("sessionsView.transcriptSearchRetry")}
                onRetry={() => {
                  props.onTranscriptSearch();
                  reset();
                }}
              />
            </div>
          </div>
        )}
      >
        {}
        <Loading
          fallback={
            <div class="sessions-transcript-search__status" aria-live="polite" aria-busy="true">
              <span class="muted">{t("sessionsView.transcriptSearchSearching")}</span>
            </div>
          }
        >
          <TranscriptSearchContent {...props} />
        </Loading>
      </Errored>
    </section>
  );
}

function TranscriptSearchContent(props: TranscriptSearchViewProps) {
  const resultState = createDeferred(() => props.transcriptSearch);
  const refreshing = () => isPending(resultState);
  const results = createMemo(() => resultState()?.results ?? []);
  const naming = createMemo(() => {
    const titles = new Map<string, string>();
    const firstKeyByTitle = new Map<string, string>();
    const duplicateTitles = new Set<string>();
    for (const row of resultState()?.sessions ?? []) {
      const title = [row.label, row.displayName, row.derivedTitle]
        .map(normalizeOptionalString)
        .find((name) => name && name !== row.key);
      if (title) {
        titles.set(row.key, title);
        const first = firstKeyByTitle.get(title);
        if (first && first !== row.key) {
          duplicateTitles.add(title);
        } else {
          firstKeyByTitle.set(title, row.key);
        }
      }
    }
    return { titles, duplicateTitles };
  });
  const retryNotice = () => {
    return resultState()?.indexing ? t("sessionsView.transcriptSearchIndexing") : null;
  };
  return (
    <div
      class="sessions-transcript-search__status"
      aria-live="polite"
      aria-busy={refreshing() ? "true" : "false"}
    >
      <Show when={retryNotice()}>
        <div class="sessions-transcript-search__notice">
          <span>{retryNotice()}</span>
          <RetryAction
            type="button"
            label={t("sessionsView.transcriptSearchRetry")}
            disabled={refreshing()}
            onRetry={() => props.onTranscriptSearch()}
          />
        </div>
      </Show>
      {(resultState()?.archivedTranscriptsExcluded ?? 0) > 0 ? (
        <div class="sessions-transcript-search__notice">
          {t("sessionsView.transcriptSearchArchivedExcluded", {
            count: String(resultState()?.archivedTranscriptsExcluded),
          })}
        </div>
      ) : undefined}
      {resultState() && results().length === 0 && !resultState()?.indexing ? (
        <div class="sessions-transcript-search__empty" role="status">
          {resultState()?.truncated
            ? t("sessionsView.transcriptSearchEmptyRecent")
            : t("sessionsView.transcriptSearchEmpty")}
        </div>
      ) : undefined}
      {results().length > 0 ? (
        <div class="sessions-transcript-search__results">
          <div class="sessions-transcript-search__summary">
            <strong>
              {t("sessionsView.transcriptSearchMatches", {
                count: String(results().length),
              })}
            </strong>
            {resultState()?.truncated ? (
              <span class="muted">{t("sessionsView.transcriptSearchTruncated")}</span>
            ) : undefined}
          </div>
          <div class="sessions-transcript-search__list">
            <For each={results()}>
              {(hit) => {
                const target = createMemo(() =>
                  messageSearchDestination(hit, {
                    basePath: props.basePath,
                    fallbackAgentId: props.agentId,
                    mainKey: props.mainKey,
                  }),
                );
                const label = createMemo(
                  () => naming().titles.get(hit.sessionKey) ?? hit.sessionKey,
                );
                const timestamp = createMemo(() =>
                  hit.timestamp > 0 ? formatRelativeTimestamp(hit.timestamp) : t("common.na"),
                );
                const timestampTitle = createMemo(() =>
                  hit.timestamp > 0 ? formatMs(hit.timestamp) : timestamp(),
                );
                const forks = createMemo(() =>
                  (hit.otherForks ?? []).map((fork) => ({
                    label: naming().titles.get(fork.sessionKey) ?? fork.sessionKey,
                    target: messageSearchDestination(
                      { ...hit, ...fork },
                      {
                        basePath: props.basePath,
                        fallbackAgentId: props.agentId,
                        mainKey: props.mainKey,
                      },
                    ),
                  })),
                );
                return (
                  <div>
                    <a
                      class="sessions-transcript-search__result"
                      href={target().href}
                      onClick={(event: MouseEvent) =>
                        handleNavigationClick(event, () =>
                          props.onNavigateToMessage(target().options),
                        )
                      }
                    >
                      <span class="sessions-transcript-search__result-header">
                        <strong>{label()}</strong>
                        <span class="muted" title={timestampTitle()}>
                          {t(`sessionsView.${hit.role}`)} · {timestamp()}
                        </span>
                      </span>
                      <span class="sessions-transcript-search__snippet">{hit.snippet}</span>
                      <Show
                        when={label() !== hit.sessionKey && naming().duplicateTitles.has(label())}
                      >
                        <span class="sessions-transcript-search__key">{hit.sessionKey}</span>
                      </Show>
                    </a>
                    <Show when={forks().length > 0}>
                      <details>
                        <summary class="muted">
                          {t("sessionsView.transcriptSearchOtherForks", {
                            count: String(forks().length),
                          })}
                        </summary>
                        <div role="list">
                          <For each={forks()}>
                            {(fork) => (
                              <div role="listitem">
                                <a
                                  class="sessions-transcript-search__result"
                                  href={fork.target.href}
                                  onClick={(event: MouseEvent) =>
                                    handleNavigationClick(event, () =>
                                      props.onNavigateToMessage(fork.target.options),
                                    )
                                  }
                                >
                                  <span class="sessions-transcript-search__snippet">
                                    {fork.label}
                                  </span>
                                </a>
                              </div>
                            )}
                          </For>
                        </div>
                      </details>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </div>
      ) : undefined}
    </div>
  );
}
