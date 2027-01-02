/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import type {
  AgentsWorkspaceGetResult,
  ControlUiSettingsContext,
  ControlUiSettingsSnapshot,
  ControlUiSettingsView,
  MemorySearchResponse,
} from "openclaw/plugin-sdk/control-ui";
import type {
  ActiveMemoryProviderResult,
  MemorySearchHit,
} from "openclaw/plugin-sdk/memory-host-search";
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

type FileResult = MemorySearchResponse["results"][number];
type SearchResult = FileResult | MemorySearchHit;
type Provider = NonNullable<ActiveMemoryProviderResult["provider"]>;
type ProviderRecord = Awaited<ReturnType<Provider["get"]>>;
type ProviderPage = Awaited<ReturnType<Provider["search"]>> & { providerId: string };
type SearchResultPage = {
  query: string;
  results: SearchResult[];
  searchMode?: MemorySearchResponse["searchMode"];
  providerId?: string;
  warning?: string;
  action?: string;
};

type MemoryMemoriesProps = {
  context: ControlUiSettingsContext;
  snapshot: ControlUiSettingsSnapshot;
};

function isExpandableWorkspaceResult(result: FileResult): boolean {
  const normalizedPath = result.path.replaceAll("\\", "/");
  const safeRelativePath =
    !normalizedPath.startsWith("/") &&
    !normalizedPath.startsWith("sessions/") &&
    !/^[a-zA-Z]:\//.test(normalizedPath) &&
    normalizedPath.split("/").every((segment) => segment && segment !== "." && segment !== "..");
  const workspaceMemoryPath =
    normalizedPath === "MEMORY.md" || normalizedPath.startsWith("memory/");
  return result.source === "memory" && safeRelativePath && workspaceMemoryPath;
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

function FileContent(props: { content: string; result: FileResult }) {
  let file!: HTMLPreElement;
  let match!: HTMLElement;
  onSettled(() => {
    file.scrollTop = Math.max(0, match.offsetTop - file.offsetTop - 24);
  });
  const lines = createMemo(() => props.content.split(/\r?\n/));
  const start = () => Math.max(0, props.result.startLine - 1);
  const end = () => Math.min(lines().length, props.result.endLine);
  return (
    <pre ref={(element) => (file = element)} class="memory-memories__file" tabindex={0}>
      <span>
        {lines().slice(0, start()).join("\n")}
        {start() ? "\n" : ""}
      </span>
      <mark ref={(element) => (match = element)} data-memory-match="true">
        {lines().slice(start(), end()).join("\n")}
      </mark>
      <span>{end() < lines().length ? `\n${lines().slice(end()).join("\n")}` : ""}</span>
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
    result: Promise<SearchResultPage | "denied" | undefined>;
  }>();
  const searchResult = createMemo(() => searchRead()?.result);
  const [openResult, setOpenResult] = createSignal<SearchResult | null>(null);
  let searchRequest: object | null = null;
  const detailRequests = new Map<string, string | Promise<string | null | undefined>>();

  onSettled(() => () => {
    searchRequest = null;
    detailRequests.clear();
  });

  function requiresAdmin(error: unknown) {
    return (
      error instanceof Error &&
      error.message ===
        "On a shared Gateway, reading an agent's private memory requires an administrator."
    );
  }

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
    setOpenResult(null);
    const params = { query: normalizedQuery, agentId };
    const result = props.context
      .request<MemorySearchResponse>("memory.search", { ...params, version: 1 })
      .catch((error: unknown) => {
        if (searchRequest !== request || props.context.signal.aborted) {
          return undefined;
        }
        if (
          asNullableRecord(error)?.code !== "INVALID_REQUEST" ||
          !(error instanceof Error) ||
          !error.message.endsWith("uses the provider runtime; retry memory.search with version: 2")
        ) {
          throw error;
        }
        return props.context.request<ProviderPage>("memory.search", { ...params, version: 2 });
      })
      .then((response) => {
        if (!response || searchRequest !== request || props.context.signal.aborted) {
          return undefined;
        }
        return "hits" in response
          ? { ...response, results: response.hits, query: normalizedQuery }
          : { ...response, query: normalizedQuery };
      })
      .catch((error: unknown) => {
        if (searchRequest !== request || props.context.signal.aborted) {
          return undefined;
        }
        if (requiresAdmin(error)) {
          return "denied" as const;
        }
        throw error;
      });
    setSearchRead({ query: normalizedQuery, result });
    void result.catch(() => undefined);
  }

  function toggleResult(result: SearchResult) {
    const opening = openResult() !== result;
    setOpenResult(opening ? result : null);
    if (opening && "path" in result && !detailRequests.has(result.path)) {
      loadDetail(result.path);
    }
  }

  function loadDetail(path: string) {
    const agentId = props.snapshot.agentId;
    if (
      !props.snapshot.connected ||
      !agentId ||
      !methodAdvertised() ||
      props.context.signal.aborted
    ) {
      return;
    }
    const request = props.context
      .request<AgentsWorkspaceGetResult>("agents.workspace.get", { agentId, path })
      .then((response) => {
        if (detailRequests.get(path) !== request || props.context.signal.aborted) {
          return undefined;
        }
        if (response.file.encoding !== "utf8") {
          detailRequests.delete(path);
          return null;
        }
        detailRequests.set(path, response.file.content);
        return response.file.content;
      })
      .catch((error: unknown) => {
        if (detailRequests.get(path) !== request || props.context.signal.aborted) {
          return undefined;
        }
        detailRequests.delete(path);
        throw error;
      });
    detailRequests.set(path, request);
    void request.catch(() => undefined);
  }

  function Detail(detailProps: { result: FileResult; panelId: string }) {
    const detail = createMemo(() => detailRequests.get(detailProps.result.path));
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

  function renderRow(result: SearchResult, index: () => number) {
    const native = "reference" in result;
    const expandable = () =>
      native
        ? props.snapshot.advertisedMethods?.includes("memory.get")
        : isExpandableWorkspaceResult(result);
    const label = native ? (result.citations?.[0]?.label ?? result.reference.id) : result.path;
    const panelId = () => `memory-detail-${index()}`;
    const [read, setRead] = createSignal<Promise<ProviderRecord | "denied" | null>>();
    let currentFrom: number | undefined;
    function readRecord(from?: number) {
      const { connected, agentId } = props.snapshot;
      if (!native || !connected || !agentId || props.context.signal.aborted) {
        return;
      }
      currentFrom = from;
      setRead(
        props.context
          .request<ProviderRecord>("memory.get", {
            agentId,
            reference: result.reference,
            from,
          })
          .catch((error: unknown) => (requiresAdmin(error) ? ("denied" as const) : null)),
      );
    }
    function ProviderDetail() {
      const record = createMemo(() => read());
      function content() {
        const value = record();
        if (value === "denied") {
          return <p role="alert">{t("memoryPage.memories.adminRequired")}</p>;
        }
        if (!value) {
          return (
            <div role="alert">
              {t("memoryPage.memories.readFailed")}{" "}
              <button
                class="btn btn--sm"
                disabled={!props.snapshot.connected}
                onClick={() => readRecord(currentFrom)}
              >
                {t("memoryPage.memories.retry")}
              </button>
            </div>
          );
        }
        if (value.status === "not_found") {
          return <p role="alert">{t("memoryPage.memories.gone")}</p>;
        }
        return (
          <>
            <pre class="memory-memories__file" tabindex={0}>
              {value.text}
            </pre>
            {value.truncated &&
              (value.nextFrom ? (
                <button
                  class="btn btn--sm"
                  disabled={!props.snapshot.connected}
                  onClick={() => {
                    const page = record();
                    if (page && page !== "denied" && page.status === "ok") {
                      readRecord(page.nextFrom);
                    }
                  }}
                >
                  {t("memoryPage.memories.nextPage")}
                </button>
              ) : (
                <p>{t("memoryPage.memories.partial")}</p>
              ))}
          </>
        );
      }
      return (
        <div id={panelId()} class="memory-memories__detail">
          <Loading on={read()} fallback={<p role="status">{t("common.loading")}</p>}>
            {content()}
          </Loading>
        </div>
      );
    }
    const details = () =>
      [
        !native &&
          t("memoryPage.memories.lineRange", {
            start: String(result.startLine),
            end: String(result.endLine),
          }),
        t(
          result.source === "sessions"
            ? "memoryPage.memories.sourceSessions"
            : "memoryPage.memories.sourceMemory",
        ),
        result.score !== undefined &&
          t("memoryPage.memories.score", { score: result.score.toFixed(2) }),
      ]
        .filter((part) => part !== false)
        .map((part) => part.replaceAll(" ", "\u00a0"))
        .join(" · ");
    function Summary() {
      return (
        <>
          <span class="settings-row__text">
            <span class="memory-memories__snippet">{native ? result.excerpt : result.snippet}</span>
            <span class="settings-row__desc memory-memories__meta">
              <code title={label}>
                <bdi>{label}</bdi>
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
            aria-expanded={openResult() === result ? "true" : "false"}
            aria-controls={panelId()}
            disabled={
              !props.snapshot.connected &&
              openResult() !== result &&
              (native || typeof detailRequests.get(result.path) !== "string")
            }
            onClick={() => {
              if (native && openResult() !== result) {
                readRecord();
              }
              toggleResult(result);
            }}
          >
            <Summary />
          </button>
        ) : (
          <div class="settings-row" data-settings-info>
            <Summary />
          </div>
        )}
        {expandable() &&
          openResult() === result &&
          (native ? <ProviderDetail /> : <Detail result={result} panelId={panelId()} />)}
      </article>
    );
  }

  function Results(resultsProps: { ready: SearchResultPage }) {
    return (
      <>
        {(resultsProps.ready.warning || resultsProps.ready.action) && (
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
              {resultsProps.ready.providerId ??
                t(
                  resultsProps.ready.searchMode === "hybrid"
                    ? "memoryPage.memories.hybridSearch"
                    : "memoryPage.memories.keywordSearch",
                )}
            </p>
            <div class="settings-group memory-memories__results">
              <For each={resultsProps.ready.results}>{renderRow}</For>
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
            {(result) =>
              result === "denied" ? (
                <p role="alert">{t("memoryPage.memories.adminRequired")}</p>
              ) : (
                <Results ready={result} />
              )
            }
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
            {!props.snapshot.connected && (
              <Empty status>{t("memoryPage.memories.reconnect")}</Empty>
            )}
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
