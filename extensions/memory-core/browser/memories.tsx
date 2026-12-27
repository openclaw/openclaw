/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import type {
  AgentsWorkspaceGetResult,
  ControlUiSettingsContext,
  ControlUiSettingsSnapshot,
  ControlUiSettingsView,
  MemorySearchResponse,
} from "openclaw/plugin-sdk/control-ui";
import { asNullableRecord, readStringField } from "openclaw/plugin-sdk/string-coerce-runtime";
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
import { createTranslator } from "./i18n/index.ts";
import { loadMessages } from "./i18n/locales.ts";
import "./memories.css";

type MemoryProviderReference = {
  providerId: string;
  id: string;
  revision?: string;
  fragment?: string;
};
type SearchResult = MemorySearchResponse["results"][number] & {
  providerReference?: MemoryProviderReference;
};
type SearchResultPage = MemorySearchResponse & { query: string };

type MemoryMemoriesProps = {
  context: ControlUiSettingsContext;
  snapshot: ControlUiSettingsSnapshot;
};

function readProviderReference(value: unknown): MemoryProviderReference | undefined {
  const record = asNullableRecord(value);
  const providerId = readStringField(record, "providerId");
  const id = readStringField(record, "id");
  if (!providerId || !id) {
    return undefined;
  }
  const revision = readStringField(record, "revision");
  const fragment = readStringField(record, "fragment");
  return {
    providerId,
    id,
    ...(revision ? { revision } : {}),
    ...(fragment ? { fragment } : {}),
  };
}

function readFragmentLineRange(
  fragment: string | undefined,
): { startLine: number; endLine: number } | undefined {
  const match = fragment?.match(/^L(\d+)-L(\d+)$/u);
  if (!match) {
    return undefined;
  }
  const startLine = Number(match[1]);
  const endLine = Number(match[2]);
  return startLine > 0 && endLine >= startLine ? { startLine, endLine } : undefined;
}

function normalizeSearchResponse(
  raw: unknown,
  agentId: string,
): MemorySearchResponse & { results: SearchResult[] } {
  const record = asNullableRecord(raw);
  if (!Array.isArray(record?.hits)) {
    return raw as MemorySearchResponse & { results: SearchResult[] };
  }
  const results: SearchResult[] = [];
  for (const hit of record.hits) {
    const hitRecord = asNullableRecord(hit);
    const reference = readProviderReference(hitRecord?.reference);
    if (!hitRecord || !reference) {
      continue;
    }
    const score = hitRecord.score;
    const lineRange = readFragmentLineRange(reference.fragment);
    results.push({
      path: reference.id,
      startLine: lineRange?.startLine ?? 1,
      endLine: lineRange?.endLine ?? 0,
      score: typeof score === "number" && Number.isFinite(score) ? score : 0,
      snippet: readStringField(hitRecord, "excerpt") ?? "",
      source: readStringField(hitRecord, "source") === "sessions" ? "sessions" : "memory",
      providerReference: reference,
    });
  }
  const warning = readStringField(record, "warning");
  return {
    agentId: readStringField(record, "agentId") ?? agentId,
    provider: readStringField(record, "providerId") ?? "memory",
    searchMode: "hybrid",
    results,
    ...(warning ? { warning } : {}),
  };
}

function resultKey(result: SearchResult, index: number): string {
  return `${index}:${result.path}:${result.startLine}:${result.endLine}`;
}

function detailCacheKey(result: SearchResult): string {
  const reference = result.providerReference;
  if (!reference) {
    return result.path;
  }
  return `provider:${reference.providerId}:${reference.id}:${reference.revision ?? ""}:${reference.fragment ?? ""}`;
}

function isSafeWorkspaceMemoryPath(path: string): boolean {
  const normalizedPath = path.replaceAll("\\", "/");
  const safeRelativePath =
    !normalizedPath.startsWith("/") &&
    !normalizedPath.startsWith("sessions/") &&
    !/^[a-zA-Z]:\//.test(normalizedPath) &&
    normalizedPath.split("/").every((segment) => segment && segment !== "." && segment !== "..");
  const workspaceMemoryPath =
    normalizedPath === "MEMORY.md" || normalizedPath.startsWith("memory/");
  return safeRelativePath && workspaceMemoryPath;
}

function isExpandableWorkspaceResult(result: SearchResult): boolean {
  if (result.providerReference) {
    // Legacy memory-core hits include session files that memory.get rejects; keep those rows
    // non-expandable while native provider references stay provider-scoped and safe to open.
    return (
      result.providerReference.providerId !== "memory-core" ||
      (result.source === "memory" && isSafeWorkspaceMemoryPath(result.providerReference.id))
    );
  }
  return result.source === "memory" && isSafeWorkspaceMemoryPath(result.path);
}

function Empty(props: { children: string; status?: boolean }) {
  return (
    <div class="settings-group">
      <p class="settings-empty" role={props.status ? "status" : undefined}>
        {props.children}
      </p>
    </div>
  );
}

function FileContent(props: { content: string; result: SearchResult }) {
  let file!: HTMLPreElement;
  let match: HTMLElement | undefined;
  const lines = createMemo(() => props.content.split(/\r?\n/));
  const start = () => Math.max(0, props.result.startLine - 1);
  const end = () => Math.min(lines().length, props.result.endLine);
  const hasMatchRange = () => props.result.endLine >= props.result.startLine;
  onSettled(() => {
    if (match) {
      file.scrollTop = Math.max(0, match.offsetTop - file.offsetTop - 24);
    }
  });
  return (
    <pre ref={(element) => (file = element)} class="memory-memories__file" tabindex={0}>
      {hasMatchRange() ? (
        <>
          <span>
            {lines().slice(0, start()).join("\n")}
            {start() ? "\n" : ""}
          </span>
          <mark ref={(element) => (match = element)} data-memory-match="true">
            {lines().slice(start(), end()).join("\n")}
          </mark>
          <span>{end() < lines().length ? `\n${lines().slice(end()).join("\n")}` : ""}</span>
        </>
      ) : (
        <span>{props.content}</span>
      )}
    </pre>
  );
}

function MemoryMemories(props: MemoryMemoriesProps) {
  const t = createTranslator(() => props.snapshot.locale);
  const methodAdvertised = () =>
    props.snapshot.advertisedMethods?.includes("memory.search") === true;
  const [query, setQuery] = createSignal("");
  const [searchRead, setSearchRead] = createSignal<{
    query: string;
    result: Promise<SearchResultPage | undefined>;
  }>();
  const searchResult = createMemo(() => searchRead()?.result);
  const [openResultKey, setOpenResultKey] = createSignal<string | null>(null);
  let searchRequest: object | null = null;
  const detailRequests = new Map<string, string | Promise<string | null | undefined>>();

  onSettled(() => () => {
    searchRequest = null;
    detailRequests.clear();
  });

  function search(value: string) {
    const normalizedQuery = value.trim();
    const agentId = props.snapshot.agentId;
    if (
      !normalizedQuery ||
      !props.snapshot.connected ||
      !agentId ||
      !methodAdvertised() ||
      props.context.signal.aborted
    ) {
      return;
    }
    const request = {};
    searchRequest = request;
    detailRequests.clear();
    setQuery(normalizedQuery);
    setOpenResultKey(null);
    const result = props.context
      .request<unknown>("memory.search", {
        version: 2,
        query: normalizedQuery,
        agentId,
      })
      .then((response) => {
        if (searchRequest !== request || props.context.signal.aborted) {
          return undefined;
        }
        return { ...normalizeSearchResponse(response, agentId), query: normalizedQuery };
      })
      .catch((error: unknown) => {
        if (searchRequest !== request || props.context.signal.aborted) {
          return undefined;
        }
        throw error;
      });
    setSearchRead({ query: normalizedQuery, result });
    void result.catch(() => undefined);
  }

  function toggleResult(result: SearchResult, index: number) {
    const key = resultKey(result, index);
    const opening = openResultKey() !== key;
    setOpenResultKey(opening ? key : null);
    if (opening && !detailRequests.has(detailCacheKey(result))) {
      loadDetail(result);
    }
  }

  function loadDetail(result: SearchResult) {
    const agentId = props.snapshot.agentId;
    const { path, providerReference } = result;
    const detailKey = detailCacheKey(result);
    if (
      !props.snapshot.connected ||
      !agentId ||
      !methodAdvertised() ||
      props.context.signal.aborted
    ) {
      return;
    }
    const request = (
      providerReference
        ? props.context
            .request<unknown>("memory.get", { agentId, reference: providerReference })
            .then((response) => {
              if (detailRequests.get(detailKey) !== request || props.context.signal.aborted) {
                return undefined;
              }
              const record = asNullableRecord(response);
              if (readStringField(record, "status") !== "ok") {
                throw new Error("Memory record unavailable");
              }
              const text = readStringField(record, "text");
              if (text === undefined) {
                detailRequests.delete(detailKey);
                return null;
              }
              detailRequests.set(detailKey, text);
              return text;
            })
        : props.context
            .request<AgentsWorkspaceGetResult>("agents.workspace.get", { agentId, path })
            .then((response) => {
              if (detailRequests.get(detailKey) !== request || props.context.signal.aborted) {
                return undefined;
              }
              if (response.file.encoding !== "utf8") {
                detailRequests.delete(detailKey);
                return null;
              }
              detailRequests.set(detailKey, response.file.content);
              return response.file.content;
            })
    ).catch((error: unknown) => {
      if (detailRequests.get(detailKey) !== request || props.context.signal.aborted) {
        return undefined;
      }
      detailRequests.delete(detailKey);
      throw error;
    });
    detailRequests.set(detailKey, request);
    void request.catch(() => undefined);
  }

  function Detail(detailProps: { result: SearchResult; panelId: string }) {
    const detail = createMemo(() => detailRequests.get(detailCacheKey(detailProps.result)));
    const loading = () => <p role="status">{t("memoryPage.memories.fileLoading")}</p>;
    return (
      <div id={detailProps.panelId} class="memory-memories__detail">
        <Loading fallback={loading()}>
          <Errored
            fallback={(error) => {
              const details = asNullableRecord(asNullableRecord(error())?.details);
              const reason = readStringField(details, "type");
              const key =
                reason === "workspace_file_not_found"
                  ? "memoryPage.memories.fileNotFound"
                  : reason === "workspace_file_too_large"
                    ? "memoryPage.memories.fileTooLarge"
                    : reason === "workspace_file_unsupported"
                      ? "memoryPage.memories.fileUnsupported"
                      : "memoryPage.memories.fileOpenFailed";
              return (
                <p class="memory-memories__detail-error" role="alert">
                  {t(key)}
                </p>
              );
            }}
          >
            <Show when={detail() !== undefined} fallback={loading()}>
              {detail() === null ? (
                <p class="memory-memories__detail-error" role="alert">
                  {t("memoryPage.memories.fileUnsupported")}
                </p>
              ) : (
                <FileContent content={detail() ?? ""} result={detailProps.result} />
              )}
            </Show>
          </Errored>
        </Loading>
      </div>
    );
  }

  function ResultRow(rowProps: { result: SearchResult; index: number }) {
    const key = () => resultKey(rowProps.result, rowProps.index);
    const expandable = () => isExpandableWorkspaceResult(rowProps.result);
    const panelId = () => `memory-detail-${rowProps.index}`;
    const details = () =>
      [
        ...(rowProps.result.endLine >= rowProps.result.startLine
          ? [
              t("memoryPage.memories.lineRange", {
                start: String(rowProps.result.startLine),
                end: String(rowProps.result.endLine),
              }),
            ]
          : []),
        t(
          rowProps.result.source === "sessions"
            ? "memoryPage.memories.sourceSessions"
            : "memoryPage.memories.sourceMemory",
        ),
        t("memoryPage.memories.score", { score: rowProps.result.score.toFixed(2) }),
      ]
        .map((part) => part.replaceAll(" ", "\u00a0"))
        .join(" · ");
    function Summary() {
      return (
        <>
          <span class="settings-row__text">
            <span class="memory-memories__snippet">{rowProps.result.snippet}</span>
            <span class="settings-row__desc memory-memories__meta">
              <code title={rowProps.result.path}>
                <bdi>{rowProps.result.path}</bdi>
              </code>
              <span>{details()}</span>
            </span>
          </span>
          {expandable() ? (
            <span class="settings-row__control">
              <span class="settings-row__chevron memory-memories__chevron">
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="m9 18 6-6-6-6" />
                </svg>
              </span>
            </span>
          ) : undefined}
        </>
      );
    }
    return (
      <article class="memory-memories__result">
        {expandable() ? (
          <button
            type="button"
            class="settings-row settings-row--nav"
            data-settings-info
            aria-expanded={openResultKey() === key() ? "true" : "false"}
            aria-controls={panelId()}
            onClick={() => toggleResult(rowProps.result, rowProps.index)}
          >
            <Summary />
          </button>
        ) : (
          <div class="settings-row" data-settings-info>
            <Summary />
          </div>
        )}
        {expandable() && openResultKey() === key() && (
          <Detail result={rowProps.result} panelId={panelId()} />
        )}
      </article>
    );
  }

  function Results(resultsProps: { ready: SearchResultPage }) {
    return (
      <>
        {(resultsProps.ready.stale || resultsProps.ready.warning) && (
          <div class="callout warn" role="status">
            {resultsProps.ready.warning && <p>{resultsProps.ready.warning}</p>}
            {resultsProps.ready.action && <p>{resultsProps.ready.action}</p>}
          </div>
        )}
        {resultsProps.ready.results.length === 0 ? (
          <Empty>{t("memoryPage.memories.empty", { query: resultsProps.ready.query })}</Empty>
        ) : (
          <section class="settings-section">
            <p class="memory-memories__summary">
              {t(
                resultsProps.ready.results.length === 1
                  ? "memoryPage.memories.resultOne"
                  : "memoryPage.memories.results",
                { count: String(resultsProps.ready.results.length) },
              )}{" "}
              ·{" "}
              {t(
                resultsProps.ready.searchMode === "hybrid"
                  ? "memoryPage.memories.hybridSearch"
                  : "memoryPage.memories.keywordSearch",
              )}
            </p>
            <div class="settings-group memory-memories__results">
              <For each={resultsProps.ready.results} keyed={(result) => result}>
                {(result, index) => <ResultRow result={result()} index={index()} />}
              </For>
            </div>
          </section>
        )}
      </>
    );
  }

  function SearchStatus() {
    return (
      <Loading
        on={searchRead()}
        fallback={<Empty status>{t("memoryPage.memories.searching")}</Empty>}
      >
        <Errored
          fallback={(_error, reset) => (
            <div class="settings-group">
              <div class="settings-row memory-memories__error" role="alert" data-settings-info>
                <p>{t("memoryPage.memories.searchFailed")}</p>
                <button
                  class="btn btn--sm"
                  disabled={!props.snapshot.connected || !props.snapshot.agentId}
                  onClick={() => {
                    search(searchRead()?.query ?? "");
                    reset();
                  }}
                >
                  {t("memoryPage.memories.retry")}
                </button>
              </div>
            </div>
          )}
        >
          <Show
            when={searchResult()}
            fallback={<Empty>{t("memoryPage.memories.idle")}</Empty>}
            keyed
          >
            {(result) => <Results ready={result} />}
          </Show>
        </Errored>
      </Loading>
    );
  }

  return (
    <openclaw-memory-memories>
      <div class="settings-page memory-memories">
        {!methodAdvertised() ? (
          <Empty>{t("memoryPage.memories.gatewayUpdateRequired")}</Empty>
        ) : (
          <>
            <form
              class="memory-memories__search"
              role="search"
              onSubmit={(event) => {
                event.preventDefault();
                search(query());
              }}
            >
              <label class="settings-control__sr-label" for="memory-search-input">
                {t("memoryPage.memories.searchLabel")}
              </label>
              <input
                id="memory-search-input"
                type="search"
                class="settings-input"
                value={query()}
                placeholder={t("memoryPage.memories.searchPlaceholder")}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
              <Loading>
                <button
                  class="btn btn--sm primary"
                  type="submit"
                  disabled={
                    !props.snapshot.connected ||
                    !props.snapshot.agentId ||
                    !query().trim() ||
                    isPending(searchResult)
                  }
                >
                  {t("memoryPage.memories.searchButton")}
                </button>
              </Loading>
            </form>
            <SearchStatus />
          </>
        )}
      </div>
    </openclaw-memory-memories>
  );
}

export const memoriesView: ControlUiSettingsView = {
  placement: { section: "memory", panel: "memories" },
  mount(container, context) {
    void loadMessages(context.props.locale);
    const [snapshot, setSnapshot] = createSignal(context.props, { ownedWrite: true });
    const dispose = render(
      () => <MemoryMemories context={context} snapshot={snapshot()} />,
      container,
    );
    return {
      update(next) {
        void loadMessages(next.locale);
        setSnapshot(next);
      },
      dispose,
    };
  },
};
