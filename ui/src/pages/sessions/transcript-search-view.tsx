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
import type { GatewaySessionRow } from "../../api/types.ts";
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
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import {
  TRANSCRIPT_SEARCH_QUERY_MAX_LENGTH,
  type TranscriptSearchState,
} from "./transcript-search.ts";

registerSessionOrganizationEnglish();

export type TranscriptSearchProps = TranscriptSearchState & {
  transcriptSearchAvailable: boolean;
  /** Beside the phone toolbar's search field the trigger needs its own icon. */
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
  onNavigateToChat: (sessionKey: string) => void;
};

function transcriptSessionTitle(row: GatewaySessionRow) {
  return [row.label, row.displayName, row.derivedTitle]
    .map(normalizeOptionalString)
    .find((name) => name && name !== row.key);
}

export function TranscriptSearchForm(props: TranscriptSearchProps) {
  let input: HTMLInputElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  const [expanded, setExpanded] = createSignal(false);
  const query = createMemo(() => props.transcriptSearchQuery);
  const queryLength = createMemo(() => query().trim().length);
  const tooLong = () => queryLength() > TRANSCRIPT_SEARCH_QUERY_MAX_LENGTH;
  // The retained controls observe pending work without holding the results boundary.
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
        {/* Query and scope changes unmount this slot; repeating the same search does not. */}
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
      {/* Its own boundary: literal matches never wait for meaning-based results. */}
      <Loading>
        <TranscriptRelatedResults {...props} />
      </Loading>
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
      const title = transcriptSessionTitle(row);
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
          {t("sessionsView.transcriptSearchEmpty")}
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
                return (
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
                );
              }}
            </For>
          </div>
        </div>
      ) : undefined}
    </div>
  );
}

function TranscriptRelatedResults(props: TranscriptSearchViewProps) {
  // A repeated search keeps the settled related sessions until its answer arrives.
  const related = createDeferred(() => props.transcriptRelatedSearch);
  const entries = createMemo(() => related() ?? []);
  return (
    <Show when={entries().length > 0}>
      <div
        class="sessions-transcript-search__results"
        role="group"
        aria-label={t("sessionsView.transcriptSearchRelated")}
      >
        <div class="sessions-transcript-search__summary">
          <strong>{t("sessionsView.transcriptSearchRelated")}</strong>
        </div>
        <div class="sessions-transcript-search__list">
          <For each={entries()}>
            {(entry) => {
              // Semantic matches have no message anchor: open the session like its row.
              const href = createMemo(
                () =>
                  sessionNavigationTarget({
                    face: resolveSessionPreferredFace(entry.row),
                    sessionKey: entry.row.key,
                    fallbackAgentId: props.agentId,
                    basePath: props.basePath,
                    row: entry.row,
                    mainKey: props.mainKey,
                  }).href,
              );
              const label = createMemo(() => transcriptSessionTitle(entry.row) ?? entry.row.key);
              return (
                <a
                  class="sessions-transcript-search__result"
                  href={href()}
                  onClick={(event: MouseEvent) =>
                    handleNavigationClick(event, () => props.onNavigateToChat(entry.row.key))
                  }
                >
                  <span class="sessions-transcript-search__result-header">
                    <strong>{label()}</strong>
                  </span>
                  <span class="sessions-transcript-search__snippet">{entry.hit.snippet}</span>
                </a>
              );
            }}
          </For>
        </div>
      </div>
    </Show>
  );
}
