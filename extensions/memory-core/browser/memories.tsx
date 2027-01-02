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
  Match,
  onSettled,
  Show,
  Switch,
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
type SearchResult = Omit<MemorySearchResponse["results"][number], "score" | "source"> & {
  score?: number;
  source?: string;
  providerReference?: MemoryProviderReference;
};
type SearchResponseData = {
  agentId: string;
  provider?: string;
  searchMode?: MemorySearchResponse["searchMode"];
  results: SearchResult[];
  stale?: true;
  warning?: string;
  action?: string;
};
type SearchResultPage = SearchResponseData & { query: string };
type DetailPage = {
  status: "ok" | "not_found" | "stale" | "unsupported" | "error" | "admin";
  text?: string;
  truncated?: boolean;
  nextFrom?: number;
  reference?: MemoryProviderReference;
};
type ResolvedDetail = DetailPage & { loadingMore?: boolean; loadMoreFailed?: boolean };
type DetailEntry = ResolvedDetail | Promise<DetailPage | undefined>;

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

function isProviderRuntimeSearchError(error: unknown): boolean {
  const record = asNullableRecord(error);
  const code = readStringField(record, "code") ?? readStringField(record, "gatewayCode");
  const message = error instanceof Error ? error.message : readStringField(record, "message");
  return (
    code === "INVALID_REQUEST" &&
    typeof message === "string" &&
    message.includes("retry memory.search with version: 2")
  );
}

function isSharedGatewayAdminRequiredError(error: unknown): boolean {
  const record = asNullableRecord(error);
  const message = error instanceof Error ? error.message : readStringField(record, "message");
  return typeof message === "string" && message.includes("requires an administrator");
}

function requiresFreshProviderSearchError(error: unknown): boolean {
  const record = asNullableRecord(error);
  const message = error instanceof Error ? error.message : readStringField(record, "message");
  if (typeof message !== "string") {
    return false;
  }
  const normalized = message.toLowerCase();
  return (
    normalized.includes("search again") &&
    (normalized.includes("revision") ||
      normalized.includes("record changed") ||
      normalized.includes("different store"))
  );
}

function normalizeSearchResponse(raw: unknown, agentId: string): SearchResponseData {
  const record = asNullableRecord(raw);
  if (!Array.isArray(record?.hits)) {
    return raw as SearchResponseData;
  }
  const results: SearchResult[] = [];
  for (const hit of record.hits) {
    const hitRecord = asNullableRecord(hit);
    const reference = readProviderReference(hitRecord?.reference);
    if (!hitRecord || !reference) {
      continue;
    }
    const score = hitRecord.score;
    const rawSource = readStringField(hitRecord, "source");
    const lineRange = readFragmentLineRange(reference.fragment);
    results.push({
      path: reference.id,
      startLine: lineRange?.startLine ?? 1,
      endLine: lineRange?.endLine ?? 0,
      ...(typeof score === "number" && Number.isFinite(score) ? { score } : {}),
      snippet: readStringField(hitRecord, "excerpt") ?? "",
      ...(rawSource ? { source: rawSource } : {}),
      providerReference: reference,
    });
  }
  const providerId = readStringField(record, "providerId");
  const providerName = providerId ?? readStringField(record, "provider");
  const warning = readStringField(record, "warning");
  return {
    agentId: readStringField(record, "agentId") ?? agentId,
    ...(providerName ? { provider: providerName } : {}),
    results,
    ...(warning ? { warning } : {}),
  };
}

function parseProviderDetail(raw: unknown): DetailPage {
  const record = asNullableRecord(raw);
  const status = readStringField(record, "status");
  if (status === "not_found") {
    return { status: "not_found" };
  }
  if (status !== "ok") {
    throw new Error("Memory record unavailable");
  }
  const text = readStringField(record, "text");
  if (text === undefined) {
    return { status: "unsupported" };
  }
  const nextFrom = record?.nextFrom;
  const nextFromLine =
    typeof nextFrom === "number" && Number.isInteger(nextFrom) && nextFrom > 0
      ? nextFrom
      : undefined;
  const reference = readProviderReference(record?.reference);
  const truncated = record?.truncated === true || nextFromLine !== undefined;
  return {
    status: "ok",
    text,
    truncated,
    ...(nextFromLine !== undefined ? { nextFrom: nextFromLine } : {}),
    ...(reference ? { reference } : {}),
  };
}

function isResolvedDetail(entry: DetailEntry | undefined): entry is ResolvedDetail {
  return entry !== undefined && !(entry instanceof Promise);
}

function resultKey(result: SearchResult, index: number): string {
  return `${index}:${result.path}:${result.startLine}:${result.endLine}`;
}

function detailCacheKey(result: SearchResult): string {
  const reference = result.providerReference;
  if (!reference) {
    return result.path;
  }
  return JSON.stringify([
    "provider",
    reference.providerId,
    reference.id,
    reference.revision ?? null,
    reference.fragment ?? null,
  ]);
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
  const [detailRevision, setDetailRevision] = createSignal(0);
  let searchRequest: object | null = null;
  let providerSearchEpoch: number | undefined;
  const detailRequests = new Map<string, DetailEntry>();
  const canRequest = () => props.snapshot.connected && Boolean(props.snapshot.agentId);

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
    setDetailRevision((revision) => revision + 1);
    setQuery(normalizedQuery);
    setOpenResultKey(null);
    const current = () => searchRequest === request && !props.context.signal.aborted;
    const epoch = props.snapshot.connectionEpoch;
    const load = async (): Promise<SearchResponseData | undefined> => {
      let response: unknown;
      let loaded = false;
      if (providerSearchEpoch !== epoch) {
        try {
          response = await props.context.request("memory.search", {
            query: normalizedQuery,
            agentId,
          });
          loaded = true;
        } catch (error: unknown) {
          if (!current() || !isProviderRuntimeSearchError(error)) {
            throw error;
          }
        }
      }
      if (!loaded) {
        if (!current()) {
          return undefined;
        }
        response = await props.context.request("memory.search", {
          version: 2,
          query: normalizedQuery,
          agentId,
        });
        providerSearchEpoch = epoch;
      }
      if (!current()) {
        return undefined;
      }
      return normalizeSearchResponse(response, agentId);
    };
    const result = load()
      .then((response) =>
        response === undefined ? undefined : { ...response, query: normalizedQuery },
      )
      .catch((error: unknown) => {
        if (!current()) {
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
    if (opening && !detailRequests.has(detailCacheKey(result))) {
      if (
        !props.snapshot.connected ||
        !props.snapshot.agentId ||
        !methodAdvertised() ||
        props.context.signal.aborted
      ) {
        return;
      }
      setOpenResultKey(key);
      loadDetail(result);
      return;
    }
    setOpenResultKey(opening ? key : null);
  }

  function requestDetailPage(
    result: SearchResult,
    agentId: string,
    from?: number,
    reference = result.providerReference,
  ): Promise<DetailPage> {
    const { path } = result;
    if (!reference) {
      return props.context
        .request<AgentsWorkspaceGetResult>("agents.workspace.get", { agentId, path })
        .then((response): DetailPage =>
          response.file.encoding === "utf8"
            ? { status: "ok", text: response.file.content, truncated: false }
            : { status: "unsupported" },
        );
    }
    return props.context
      .request("memory.get", {
        agentId,
        reference,
        ...(from === undefined ? {} : { from }),
      })
      .then((response) => parseProviderDetail(response));
  }

  function loadDetail(result: SearchResult) {
    const agentId = props.snapshot.agentId;
    const detailKey = detailCacheKey(result);
    if (
      !props.snapshot.connected ||
      !agentId ||
      !methodAdvertised() ||
      props.context.signal.aborted
    ) {
      return;
    }
    const request = requestDetailPage(result, agentId)
      .then((page): DetailPage | undefined => {
        if (detailRequests.get(detailKey) !== request || props.context.signal.aborted) {
          return undefined;
        }
        detailRequests.set(detailKey, page);
        setDetailRevision((revision) => revision + 1);
        return page;
      })
      .catch((error: unknown) => {
        if (detailRequests.get(detailKey) !== request || props.context.signal.aborted) {
          return undefined;
        }
        if (isSharedGatewayAdminRequiredError(error)) {
          const adminPage: DetailPage = { status: "admin" };
          detailRequests.set(detailKey, adminPage);
          setDetailRevision((revision) => revision + 1);
          return adminPage;
        }
        if (requiresFreshProviderSearchError(error)) {
          const stalePage: DetailPage = { status: "stale" };
          detailRequests.set(detailKey, stalePage);
          setDetailRevision((revision) => revision + 1);
          return stalePage;
        }
        if (result.providerReference) {
          const failedPage: DetailPage = { status: "error" };
          detailRequests.set(detailKey, failedPage);
          setDetailRevision((revision) => revision + 1);
          return failedPage;
        }
        detailRequests.delete(detailKey);
        throw error;
      });
    detailRequests.set(detailKey, request);
    void request.catch(() => undefined);
  }

  function retryDetail(result: SearchResult) {
    if (!canRequest() || !methodAdvertised() || props.context.signal.aborted) {
      return;
    }
    detailRequests.delete(detailCacheKey(result));
    setDetailRevision((revision) => revision + 1);
    loadDetail(result);
  }

  function loadMoreDetail(result: SearchResult) {
    const agentId = props.snapshot.agentId;
    const detailKey = detailCacheKey(result);
    const currentEntry = detailRequests.get(detailKey);
    if (
      !result.providerReference ||
      !props.snapshot.connected ||
      !agentId ||
      !methodAdvertised() ||
      props.context.signal.aborted ||
      !isResolvedDetail(currentEntry) ||
      currentEntry.status !== "ok" ||
      currentEntry.loadingMore ||
      currentEntry.nextFrom === undefined
    ) {
      return;
    }
    const pending: ResolvedDetail = {
      ...currentEntry,
      loadingMore: true,
      loadMoreFailed: false,
    };
    detailRequests.set(detailKey, pending);
    setDetailRevision((revision) => revision + 1);
    void requestDetailPage(
      result,
      agentId,
      currentEntry.nextFrom,
      currentEntry.reference ?? result.providerReference,
    )
      .then((page) => {
        if (detailRequests.get(detailKey) !== pending || props.context.signal.aborted) {
          return;
        }
        if (page.status === "ok") {
          const reference = page.reference ?? currentEntry.reference;
          detailRequests.set(detailKey, {
            status: "ok",
            text: `${currentEntry.text ?? ""}\n${page.text ?? ""}`,
            truncated: page.truncated,
            ...(page.nextFrom !== undefined ? { nextFrom: page.nextFrom } : {}),
            ...(reference ? { reference } : {}),
          });
        } else {
          detailRequests.set(detailKey, page);
        }
        setDetailRevision((revision) => revision + 1);
      })
      .catch((error: unknown) => {
        if (detailRequests.get(detailKey) !== pending || props.context.signal.aborted) {
          return;
        }
        detailRequests.set(
          detailKey,
          isSharedGatewayAdminRequiredError(error)
            ? { status: "admin" }
            : requiresFreshProviderSearchError(error)
              ? { status: "stale" }
              : { ...currentEntry, loadingMore: false, loadMoreFailed: true },
        );
        setDetailRevision((revision) => revision + 1);
      });
  }

  function DetailBody(detailBodyProps: { state: ResolvedDetail; result: SearchResult }) {
    return (
      <Switch>
        <Match when={detailBodyProps.state.status === "not_found"}>
          <div class="memory-memories__detail-missing">
            <p class="memory-memories__detail-error" role="alert">
              {t("memoryPage.memories.recordNotFound")}
            </p>
            <button
              type="button"
              class="btn btn--sm"
              disabled={!canRequest()}
              onClick={() => search(searchRead()?.query ?? "")}
            >
              {t("memoryPage.memories.searchAgain")}
            </button>
          </div>
        </Match>
        <Match when={detailBodyProps.state.status === "stale"}>
          <div class="memory-memories__detail-missing">
            <p class="memory-memories__detail-error" role="alert">
              {t("memoryPage.memories.recordChanged")}
            </p>
            <button
              type="button"
              class="btn btn--sm"
              disabled={!canRequest()}
              onClick={() => search(searchRead()?.query ?? "")}
            >
              {t("memoryPage.memories.searchAgain")}
            </button>
          </div>
        </Match>
        <Match when={detailBodyProps.state.status === "admin"}>
          <div class="memory-memories__detail-missing">
            <p class="memory-memories__detail-error" role="alert">
              {t("memoryPage.memories.recordRequiresAdmin")}
            </p>
          </div>
        </Match>
        <Match when={detailBodyProps.state.status === "error"}>
          <div class="memory-memories__detail-missing">
            <p class="memory-memories__detail-error" role="alert">
              {t("memoryPage.memories.recordOpenFailed")}
            </p>
            <button
              type="button"
              class="btn btn--sm"
              disabled={!canRequest()}
              onClick={() => retryDetail(detailBodyProps.result)}
            >
              {t("memoryPage.memories.retry")}
            </button>
          </div>
        </Match>
        <Match when={detailBodyProps.state.status === "unsupported"}>
          <p class="memory-memories__detail-error" role="alert">
            {t("memoryPage.memories.fileUnsupported")}
          </p>
        </Match>
        <Match when={detailBodyProps.state.status === "ok"}>
          <>
            <FileContent
              content={detailBodyProps.state.text ?? ""}
              result={detailBodyProps.result}
            />
            <Show when={detailBodyProps.state.truncated}>
              <div class="memory-memories__detail-more">
                <p role="status">{t("memoryPage.memories.recordMoreAvailable")}</p>
                <Show when={detailBodyProps.state.nextFrom !== undefined}>
                  <button
                    type="button"
                    class="btn btn--sm"
                    disabled={!canRequest() || detailBodyProps.state.loadingMore === true}
                    onClick={() => loadMoreDetail(detailBodyProps.result)}
                  >
                    {t("memoryPage.memories.recordLoadMore")}
                  </button>
                </Show>
              </div>
            </Show>
            <Show when={detailBodyProps.state.loadMoreFailed === true}>
              <p class="memory-memories__detail-error" role="alert">
                {t("memoryPage.memories.recordLoadFailed")}
              </p>
            </Show>
          </>
        </Match>
      </Switch>
    );
  }

  function Detail(detailProps: { result: SearchResult; panelId: string }) {
    const detail = createMemo(() => {
      detailRevision();
      return detailRequests.get(detailCacheKey(detailProps.result));
    });
    const resolved = createMemo(() => {
      const entry = detail();
      return isResolvedDetail(entry) ? entry : undefined;
    });
    const loading = () => (
      <p role="status">
        {t(
          detailProps.result.providerReference
            ? "memoryPage.memories.recordLoading"
            : "memoryPage.memories.fileLoading",
        )}
      </p>
    );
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
            <Show when={resolved()} fallback={loading()}>
              {(state) => <DetailBody state={state()} result={detailProps.result} />}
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
    const details = () => {
      const parts: string[] = [];
      if (rowProps.result.endLine >= rowProps.result.startLine) {
        parts.push(
          t("memoryPage.memories.lineRange", {
            start: String(rowProps.result.startLine),
            end: String(rowProps.result.endLine),
          }),
        );
      }
      if (rowProps.result.source) {
        const source = rowProps.result.source;
        parts.push(
          source === "sessions"
            ? t("memoryPage.memories.sourceSessions")
            : source === "memory"
              ? t("memoryPage.memories.sourceMemory")
              : source,
        );
      }
      if (typeof rowProps.result.score === "number") {
        parts.push(t("memoryPage.memories.score", { score: rowProps.result.score.toFixed(2) }));
      }
      return parts.map((part) => part.replaceAll(" ", "\u00a0")).join(" · ");
    };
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
              )}
              <Show when={resultsProps.ready.searchMode}>
                {(mode) => (
                  <>
                    {" · "}
                    {t(
                      mode() === "hybrid"
                        ? "memoryPage.memories.hybridSearch"
                        : "memoryPage.memories.keywordSearch",
                    )}
                  </>
                )}
              </Show>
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
          fallback={(error, reset) => (
            <div class="settings-group">
              <div class="settings-row memory-memories__error" role="alert" data-settings-info>
                <p>
                  {t(
                    isSharedGatewayAdminRequiredError(error())
                      ? "memoryPage.memories.searchRequiresAdmin"
                      : "memoryPage.memories.searchFailed",
                  )}
                </p>
                <Show when={!isSharedGatewayAdminRequiredError(error())}>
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
                </Show>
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
