import "./meetings.css";
import type {
  TranscriptsExportParams,
  TranscriptsExportResult,
  TranscriptsGetResult,
  TranscriptsListResult,
} from "@openclaw/gateway-protocol";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createLoadingBoundary } from "@solidjs/signals";
import {
  action,
  createEffect,
  createMemo,
  createOptimistic,
  createSignal,
  createStore,
  isPending,
  latest,
  onCleanup,
  onSettled,
} from "solid-js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { hasOperatorReadAccess, hasOperatorWriteAccess } from "../../app/operator-access.ts";
import { createGatewayConnectionLifecycle } from "../../lib/gateway-connection-lifecycle.ts";
import { isArchiveAccessDeniedError } from "../../lib/gateway-errors.ts";
import { createPageRequest } from "../../lib/page-request.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { showToast } from "../../lib/toast.ts";
import { SETTINGS_SEARCH_TARGETS } from "../config/settings-targets.ts";
import {
  transcriptListParams,
  transcriptRouteSearch,
  TRANSCRIPT_PAGE_SIZE,
  TRANSCRIPT_QUERY_LIMIT,
  TRANSCRIPT_FILTER_KEYS,
} from "./route-state.ts";
import { TranscriptsView } from "./view.tsx";

const STOPPED_SPEECH_CONTINUATION_LIMIT = 100;

type GatewayClient = NonNullable<ApplicationContext["gateway"]["snapshot"]["client"]>;
type ArchiveReadResults = {
  "transcripts.list": TranscriptsListResult;
  "transcripts.get": TranscriptsGetResult;
  "transcripts.export": TranscriptsExportResult;
};
type LibraryOrigin = { selector: string; listParams: string; rowTop: number };
// Cancellation settles presentation even when the retired RPC replies later.
type Operation = {
  abort: AbortController;
  completion: ReturnType<typeof Promise.withResolvers<void>>;
};
// Requests stay synchronous; Solid observes the already-admitted completion.
function createArchiveRead(load: (signal: AbortSignal, search?: string) => Promise<void>) {
  const [receipt, setReceipt] = createSignal<Promise<void> | null>(null, { ownedWrite: true });
  const read = createMemo(() => receipt());
  // Attribute consumers need a local fallback too, without suspending the page chrome.
  const loading = createLoadingBoundary(
    () => isPending(read),
    () => true,
  );
  const request = createPageRequest(() => {}, {
    task: (search: string | undefined, { signal }) => load(signal, search),
    onComplete: () => {},
    onError: (cause) => {
      throw cause;
    },
  });
  let manualRefreshKey: string | undefined;
  function run(search?: string, refreshKey?: string) {
    manualRefreshKey = refreshKey;
    const completion = request.run(search);
    // Inactive tabs may not consume their read until later; the memo owns visible errors.
    void completion.catch(() => {});
    void setReceipt(completion);
    return completion;
  }
  const cancel = () => {
    request.reset();
    setReceipt(null);
  };
  onCleanup(request.cancel);
  return {
    get pending() {
      return request.pending;
    },
    read,
    loading,
    abort: cancel,
    run,
    refresh(search: string, key: string) {
      if (!request.pending || manualRefreshKey !== key) {
        void run(search, key);
      }
    },
  };
}

export function MeetingsPage(props: { routeSearch?: string }) {
  // Navigation can advance while a presentation action awaits its admitted request.
  const routeSearch = () => latest(() => props.routeSearch ?? "");
  const context = useApplication();
  const projection = projectGateway(context.gateway);
  const connection = createMemo(() => {
    const { phase, offlineStable } = projection.read().snapshot;
    if (phase === "connected") {
      return "connected";
    }
    return phase === "connecting" && !offlineStable ? "connecting" : "unavailable";
  });
  const gateway = createGatewayConnectionLifecycle(context.gateway.snapshot);
  let active = true;
  const [drafts, setDrafts] = createStore<Record<string, string>>({});
  const [list, setList] = createSignal<TranscriptsListResult | null>(null, { ownedWrite: true });
  const [listDenial, setListDenial] = createSignal<unknown>(null, { ownedWrite: true });
  const [readerDenial, setReaderDenial] = createSignal<unknown>(null, { ownedWrite: true });
  let accessGeneration = 0;
  let readerCursor: string | null = null;
  let readerLimit = TRANSCRIPT_PAGE_SIZE;
  let useSmallPages = false;
  let loadedReaderCursor: string | null = null;
  let lastReaderRefresh = 0;
  const [now, setNow] = createSignal(Date.now());
  const [summary, setSummary] = createSignal<TranscriptsGetResult | null>(null, {
    ownedWrite: true,
  });
  // Keep the attempt until the selection changes or the operator explicitly retries.
  let summaryOperation: Operation | null = null;
  const [generating, setGenerating] = createOptimistic(false);
  const presentSummary = action(function* (completion: Promise<void>) {
    setGenerating(true);
    yield completion;
  });
  const [readerPages, setReaderPages] = createStore<TranscriptsGetResult[]>([]);
  const [downloadStarted, setDownloadStarted] = createSignal(false, { ownedWrite: true });
  let exportOperation: Operation | null = null;
  const [exporting, setExporting] = createOptimistic(false);
  const presentExport = action(function* (completion: Promise<void>) {
    setExporting(true);
    yield completion;
  });
  let focusSelection = false;
  let libraryOrigin: LibraryOrigin | null = null;
  let pendingLibraryReturn: LibraryOrigin | null = null;
  const libraryRows = new Map<string, HTMLAnchorElement>();
  const focusTargets: Partial<Record<"search" | "reader-title" | "reader-error", HTMLElement>> = {};
  const focusCurrentTarget = () => {
    if (!active || !focusSelection) {
      return;
    }
    const target = selection().selector
      ? [focusTargets["reader-error"], focusTargets["reader-title"]].find(
          (element) => element?.isConnected,
        )
      : focusTargets.search;
    if (target?.isConnected) {
      target.focus();
      focusSelection = false;
    }
  };

  function finishLibraryReturn(origin: LibraryOrigin, loaded: boolean) {
    if (!active || pendingLibraryReturn !== origin || selection().selector) {
      return;
    }
    pendingLibraryReturn = null;
    const row = loaded ? libraryRows.get(origin.selector) : undefined;
    const pane = row?.closest("main");
    if (pane && row?.isConnected) {
      row.focus({ preventScroll: true });
      pane.scrollBy({
        top: row.getBoundingClientRect().top - pane.getBoundingClientRect().top - origin.rowTop,
        behavior: "instant",
      });
    } else {
      focusSelection = true;
      focusCurrentTarget();
    }
  }

  const listTask = createArchiveRead(async (signal, search = routeSearch()) => {
    const client = requestClient();
    const params = transcriptListParams(search);
    if (!client || !params) {
      return;
    }
    const selector = selection(search).selector;
    await readArchive({
      client,
      method: "transcripts.list",
      params,
      signal,
      current: () =>
        selection().selector === selector &&
        JSON.stringify(transcriptListParams(routeSearch())) === JSON.stringify(params),
      accept: (result) => {
        setListDenial(null);
        setList(result);
      },
    });
  });
  const summaryTask = createArchiveRead(async (signal, search = routeSearch()) => {
    const client = requestClient();
    const selector = selection(search).selector;
    if (!client || !selector) {
      return;
    }
    await readArchive({
      client,
      method: "transcripts.get",
      params: { selector },
      signal,
      current: () => selection().selector === selector,
      accept: (result, current) => {
        setReaderDenial(null);
        setSummary(result);
        onSettled(() => {
          focusCurrentTarget();
          if (current()) {
            void generateMissingSummary(result);
          }
        });
      },
    });
  });
  const readerTask = createArchiveRead(async (signal, search = routeSearch()) => {
    const client = requestClient();
    const { selector, query } = selection(search);
    let cursor = readerCursor;
    if (!client || !selector) {
      return;
    }
    const params = {
      selector,
      includeUtterances: true,
      query: query || undefined,
      cursor: cursor ?? undefined,
      limit: readerLimit,
    };
    let smallerPages = false;
    let firstHalf: TranscriptsGetResult | undefined;
    await readArchive({
      client,
      method: "transcripts.get",
      params,
      recover: async (error, send, current) => {
        const rejection = asNullableRecord(error);
        if (
          params.limit === TRANSCRIPT_PAGE_SIZE ||
          document.visibilityState === "hidden" ||
          rejection?.gatewayCode !== "INVALID_REQUEST" ||
          asNullableRecord(rejection.details)?.type !== "transcript_result_too_large"
        ) {
          throw error;
        }
        smallerPages = true;
        const small = { ...params, limit: TRANSCRIPT_PAGE_SIZE };
        const first = await send(small);
        if (cursor !== loadedReaderCursor || !first.nextCursor || first.nextCursor === cursor) {
          return first;
        }
        if (!current() || document.hidden) {
          return undefined;
        }
        firstHalf = first;
        return send({ ...small, cursor: first.nextCursor });
      },
      signal,
      current: () =>
        selection().selector === selector && selection().query === query && readerCursor === cursor,
      accept: (result, current) => {
        setReaderDenial(null);
        // A background read replaces the current page; only forward paging appends.
        setReaderPages((pages) => {
          if (!cursor) {
            pages.length = 0;
          } else if (cursor === loadedReaderCursor) {
            pages.pop();
          }
          if (firstHalf) {
            pages.push(firstHalf);
          }
          pages.push(result);
        });
        if (smallerPages) {
          useSmallPages = true;
          readerLimit = TRANSCRIPT_PAGE_SIZE;
        }
        if (firstHalf) {
          readerCursor = cursor = firstHalf.nextCursor;
        }
        loadedReaderCursor = cursor;
        onSettled(focusCurrentTarget);
        if (
          document.visibilityState !== "hidden" &&
          result.nextCursor &&
          result.nextCursor !== cursor
        ) {
          const nextCursor = result.nextCursor;
          queueMicrotask(() => {
            if (current() && document.visibilityState !== "hidden") {
              readerCursor = nextCursor;
              readerLimit =
                !useSmallPages &&
                Object.is(result.session.active, false) &&
                result.session.stoppedAt
                  ? STOPPED_SPEECH_CONTINUATION_LIMIT
                  : TRANSCRIPT_PAGE_SIZE;
              void readerTask.run();
            }
          });
        }
      },
    });
  });
  function requestClient() {
    const snapshot = context?.gateway.snapshot;
    return active &&
      snapshot?.phase === "connected" &&
      hasOperatorReadAccess(snapshot.hello?.auth ?? null)
      ? snapshot.client
      : null;
  }

  function selection(search = routeSearch()) {
    const query = new URLSearchParams(search);
    return {
      selector: query.get("selector") ?? "",
      query: (query.get("find") ?? "").slice(0, TRANSCRIPT_QUERY_LIMIT),
    };
  }

  function readerTab(): "text" | "summary" {
    const params = new URLSearchParams(routeSearch());
    if (params.has("tab")) {
      return params.get("tab") === "transcript" ? "text" : "summary";
    }
    return selection().query ? "text" : "summary";
  }

  function captureArchiveRequest(client: GatewayClient | null) {
    const scope = gateway.capture();
    const owner = context.gateway;
    const hello = owner.snapshot.hello;
    const auth = owner.snapshot.hello?.auth;
    const generation = accessGeneration;
    return {
      scope,
      auth,
      isCurrent: () =>
        requestClient() === client &&
        context.gateway === owner &&
        owner.snapshot.hello === hello &&
        owner.snapshot.hello?.auth === auth &&
        scope !== null &&
        gateway.isCurrent(scope) &&
        accessGeneration === generation,
    };
  }

  async function readArchive<Method extends keyof ArchiveReadResults>(request: {
    client: GatewayClient;
    method: Method;
    params: unknown;
    recover?: (
      error: unknown,
      send: (params: unknown) => Promise<ArchiveReadResults[Method]>,
      current: () => boolean,
    ) => Promise<ArchiveReadResults[Method] | undefined>;
    signal: AbortSignal;
    current: () => boolean;
    accept: (result: ArchiveReadResults[Method], current: () => boolean) => void;
  }) {
    const requestScope = captureArchiveRequest(request.client);
    const current = () => !request.signal.aborted && requestScope.isCurrent() && request.current();
    try {
      const send = (params: unknown) =>
        request.client.request<ArchiveReadResults[Method]>(request.method, params, {
          signal: request.signal,
        });
      const result = await send(request.params).catch((error: unknown) => {
        if (!current() || isArchiveAccessDeniedError(error) || !request.recover) {
          throw error;
        }
        return request.recover(error, send, current);
      });
      if (!result || !current()) {
        return;
      }
      return request.accept(result, current);
    } catch (error) {
      if (!current()) {
        return;
      }
      if (isArchiveAccessDeniedError(error)) {
        // Archive access is shared across these RPCs. Retire every older request,
        // but leave cursor intent alone: denial requires an explicit retry.
        accessGeneration++;
        cancelSummaryGeneration();
        setListDenial(error);
        setReaderDenial(error);
        setList(null);
        setSummary(null);
        setReaderPages((pages) => {
          pages.length = 0;
        });
        cancelExport();
        onSettled(focusCurrentTarget);
      }
      throw error;
    }
  }

  function resetConnection() {
    libraryOrigin = null;
    pendingLibraryReturn = null;
    cancelSummaryGeneration();
    setList(null);
    setListDenial(null);
    setReaderDenial(null);
    setSummary(null);
    lastReaderRefresh = 0;
    listTask.abort();
    summaryTask.abort();
    readerTask.abort();
    cancelExport();
    resetReader();
  }

  function resetReader() {
    readerCursor = null;
    readerLimit = TRANSCRIPT_PAGE_SIZE;
    useSmallPages = false;
    loadedReaderCursor = null;
    setReaderPages((pages) => {
      pages.length = 0;
    });
  }

  function cancelExport() {
    const previous = exportOperation;
    exportOperation = null;
    previous?.abort.abort();
    previous?.completion.resolve();
    setDownloadStarted(false);
  }

  function cancelSummaryGeneration() {
    const previous = summaryOperation;
    summaryOperation = null;
    previous?.abort.abort();
    previous?.completion.resolve();
  }

  async function generateMissingSummary(page = summary()) {
    const client = requestClient();
    const { selector } = selection();
    const requestScope = captureArchiveRequest(client);
    if (
      !client ||
      !selector ||
      !requestScope.scope ||
      readerDenial() ||
      !hasOperatorWriteAccess(requestScope.auth ?? null) ||
      !page ||
      page.summary ||
      page.session.utteranceCount === 0 ||
      summaryOperation !== null
    ) {
      return;
    }
    const operation = {
      abort: new AbortController(),
      completion: Promise.withResolvers<void>(),
    };
    summaryOperation = operation;
    const current = () =>
      !operation.abort.signal.aborted &&
      summaryOperation === operation &&
      requestScope.isCurrent() &&
      selection().selector === selector;
    // Live authority and result publication stay outside the action's held snapshot.
    const completed = (async () => {
      try {
        const result = await client.request<TranscriptsGetResult>(
          "transcripts.summarize",
          { selector },
          {
            signal: operation.abort.signal,
            // Allow the shared summary lane to drain an earlier generation before inference.
            timeoutMs: 120000,
          },
        );
        if (!current()) {
          return;
        }
        summaryTask.abort();
        setSummary(result);
      } catch {
        if (current()) {
          showToast({
            severity: "error",
            message: t("transcripts.summaryError"),
            actionLabel: t("common.retry"),
            signal: operation.abort.signal,
            onAction: () => {
              if (summaryOperation === operation && selection().selector === selector) {
                cancelSummaryGeneration();
                void generateMissingSummary();
              }
            },
          });
        }
      } finally {
        operation.completion.resolve();
      }
    })();
    await Promise.resolve();
    return current() ? presentSummary(operation.completion.promise) : completed;
  }

  function navigate(patch: Record<string, string | null>, originRow?: HTMLAnchorElement) {
    const search = routeSearch();
    if (originRow && patch.selector && !selection(search).selector) {
      const params = transcriptListParams(search);
      const pane = originRow.closest("main");
      const searchField = focusTargets.search;
      libraryOrigin = null;
      if (params && (params.cursor || list()?.nextCursor) && pane && searchField) {
        const paneTop = pane.getBoundingClientRect().top;
        if (searchField.getBoundingClientRect().bottom <= paneTop) {
          libraryOrigin = {
            selector: patch.selector,
            listParams: JSON.stringify(params),
            rowTop: originRow.getBoundingClientRect().top - paneTop,
          };
        }
      }
    }
    // Clear/submit must also synchronize when the URL value was already equal.
    setDrafts((draft) => {
      for (const [key, value] of Object.entries(patch)) {
        draft[key] = value ?? "";
      }
    });
    context.navigate("meetings", {
      search: transcriptRouteSearch(search, patch),
    });
  }

  function refresh() {
    const search = routeSearch();
    cancelExport();
    // Refresh the selected speech page in place, as live updates do. A denied
    // reader has no accepted pages and must recover from its first page.
    if (!readerPages.length) {
      resetReader();
    }
    // A refresh starts a new cursor snapshot, rather than reusing an old list page.
    if (new URLSearchParams(search).has("cursor")) {
      navigate({ cursor: null });
    } else {
      void listTask.run();
    }
    const { selector, query } = selection(search);
    summaryTask.refresh(search, JSON.stringify([accessGeneration, selector]));
    readerTask.refresh(search, JSON.stringify([accessGeneration, selector, query, readerCursor]));
  }

  function refreshLive(foreground = false) {
    if (
      !requestClient() ||
      document.visibilityState === "hidden" ||
      listDenial() ||
      readerDenial()
    ) {
      return;
    }
    const currentTime = Date.now();
    setNow(currentTime);
    if (!listTask.pending) {
      void listTask.run();
    }
    if (!selection().selector) {
      return;
    }
    const session = summary()?.session ?? readerPages.at(-1)?.session;
    const storedSummary = summary()?.summary;
    const interimSummary =
      session?.stoppedAt &&
      storedSummary?.generatedAt &&
      Date.parse(storedSummary.generatedAt) < Date.parse(session.stoppedAt);
    // Interim notes remain visible while the final summary is being generated.
    const interval = session?.active || !storedSummary || interimSummary ? 3000 : 15000;
    if (!foreground && currentTime - lastReaderRefresh < interval) {
      return;
    }
    lastReaderRefresh = currentTime;
    for (const task of [summaryTask, readerTask]) {
      if (!task.pending) {
        void task.run();
      }
    }
  }

  async function download(format: TranscriptsExportParams["format"]) {
    const client = requestClient();
    const { selector } = selection();
    if (!client || !selector || exportOperation !== null) {
      return;
    }
    const operation = {
      abort: new AbortController(),
      completion: Promise.withResolvers<void>(),
    };
    exportOperation = operation;
    setDownloadStarted(false);
    const current = () => exportOperation === operation && !operation.abort.signal.aborted;
    const completed = (async () => {
      try {
        await readArchive({
          client,
          method: "transcripts.export",
          params: { selector, format },
          signal: operation.abort.signal,
          current: () => selection().selector === selector,
          accept: (result) => {
            const bytes = Uint8Array.from(atob(result.data), (character) =>
              character.charCodeAt(0),
            );
            const url = URL.createObjectURL(new Blob([bytes], { type: result.mimeType }));
            const anchor = document.createElement("a");
            try {
              anchor.href = url;
              anchor.download = result.filename;
              document.body.append(anchor);
              anchor.click();
              setDownloadStarted(true);
            } finally {
              anchor.remove();
              // Allow the browser to consume the object URL before releasing the bytes.
              window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            }
          },
        });
      } catch {
        if (current()) {
          showToast({ severity: "error", message: t("transcripts.exportError") });
        }
      } finally {
        if (exportOperation === operation) {
          exportOperation = null;
        }
        operation.completion.resolve();
      }
    })();
    // Let input drafts settle before opening the presentation transaction.
    await Promise.resolve();
    return current() ? presentExport(operation.completion.promise) : completed;
  }

  let previousSearch: string | undefined;
  let previousListParams: string | undefined;
  let connectionHello: unknown;
  let connectionAuth: unknown;
  createEffect(
    () => ({ snapshot: projection.read().snapshot, search: routeSearch() }),
    ({ snapshot, search }) => {
      const connectionChanged = gateway.transition(snapshot);
      const authorizationChanged =
        snapshot.hello !== connectionHello || snapshot.hello?.auth !== connectionAuth;
      connectionHello = snapshot.hello;
      connectionAuth = snapshot.hello?.auth;
      if (connectionChanged || authorizationChanged) {
        gateway.invalidate();
        resetConnection();
      }
      const previous = new URLSearchParams(previousSearch);
      const next = new URLSearchParams(search);
      const selectorChanged = previous.get("selector") !== next.get("selector");
      const queryChanged = previous.get("find") !== next.get("find");
      const listParams = JSON.stringify(transcriptListParams(search));
      const filtersChanged = previousListParams !== listParams;
      if (previousSearch !== search) {
        pendingLibraryReturn = null;
      }
      const returning =
        selectorChanged &&
        !next.get("selector") &&
        libraryOrigin?.selector === previous.get("selector") &&
        libraryOrigin.listParams === listParams
          ? libraryOrigin
          : null;
      if (filtersChanged || (selectorChanged && libraryOrigin?.selector !== next.get("selector"))) {
        libraryOrigin = null;
      }
      if (selectorChanged) {
        cancelSummaryGeneration();
        setSummary(null);
        lastReaderRefresh = 0;
      }
      if (filtersChanged) {
        setList(null);
      }
      if (previousSearch !== search) {
        setDrafts((draft) => {
          for (const key of [...TRANSCRIPT_FILTER_KEYS, "find"]) {
            if (
              previous.get(key) !== next.get(key) ||
              previousSearch === undefined ||
              (key === "find" && selectorChanged)
            ) {
              draft[key] = next.get(key) ?? "";
            }
          }
        });
      }
      if (selectorChanged || queryChanged) {
        resetReader();
        cancelExport();
        focusSelection = previousSearch !== undefined && !returning;
        if (returning) {
          const focused = document.activeElement;
          if (
            focused === document.body ||
            focused === libraryRows.get(returning.selector) ||
            focused?.closest(".transcripts-reader")
          ) {
            pendingLibraryReturn = returning;
          }
        }
      }
      if (connectionChanged || authorizationChanged || filtersChanged || selectorChanged) {
        const completion = listTask.run(search);
        if (returning) {
          const restore = (loaded: boolean) => {
            onSettled(() => {
              requestAnimationFrame(() => finishLibraryReturn(returning, loaded));
            });
          };
          void completion.then(
            () => restore(true),
            () => restore(false),
          );
        }
      }
      if (connectionChanged || authorizationChanged || selectorChanged) {
        void summaryTask.run(search);
      }
      if (connectionChanged || authorizationChanged || selectorChanged || queryChanged) {
        void readerTask.run(search);
      }
      previousSearch = search;
      previousListParams = listParams;
      onSettled(focusCurrentTarget);
    },
  );
  onSettled(() => {
    const timer = globalThis.setInterval(() => refreshLive(), 3_000);
    const activate = () => refreshLive(true);
    const stopVisibility = listen(document, "visibilitychange", activate);
    const stopFocus = listen(globalThis, "focus", activate);
    const stopFocusChange = listen(document, "focusin", (event) => {
      if (pendingLibraryReturn && event.target !== libraryRows.get(pendingLibraryReturn.selector)) {
        pendingLibraryReturn = null;
      }
    });
    return () => {
      stopVisibility();
      stopFocus();
      stopFocusChange();
      active = false;
      gateway.dispose();
      cancelSummaryGeneration();
      cancelExport();
      globalThis.clearInterval(timer);
    };
  });

  const activeReaderTask = () => (readerTab() === "summary" ? summaryTask : readerTask);
  return (
    <openclaw-meetings-page>
      <TranscriptsView
        onLibraryRow={(selector, row) => {
          libraryRows.set(selector, row);
          return () => {
            if (libraryRows.get(selector) === row) {
              libraryRows.delete(selector);
            }
          };
        }}
        onFocusTarget={(kind, element) => {
          focusTargets[kind] = element;
          focusCurrentTarget();
          return () => {
            if (focusTargets[kind] === element) {
              delete focusTargets[kind];
            }
          };
        }}
        basePath={context.basePath}
        now={now()}
        search={routeSearch()}
        drafts={drafts}
        onDraft={(key, value) =>
          setDrafts((draft) => {
            draft[key] = value;
          })
        }
        connection={connection()}
        allowed={hasOperatorReadAccess(projection.read().snapshot.hello?.auth ?? null)}
        list={requestClient() ? list() : null}
        listRead={listTask.read}
        listLoading={!listDenial() && listTask.loading()}
        listError={listDenial()}
        reader={{
          get summary() {
            return summary();
          },
          get pages() {
            return readerPages;
          },
          read: () => activeReaderTask().read(),
          get loading() {
            return activeReaderTask().loading();
          },
          get error() {
            return readerDenial();
          },
        }}
        readerTab={readerTab()}
        summaryGenerating={generating()}
        exporting={exporting()}
        downloadStarted={downloadStarted()}
        onNavigate={navigate}
        onOpenCaptureSettings={() => {
          const target = SETTINGS_SEARCH_TARGETS.meetingCapture;
          context.navigate(target.routeId, { search: target.search, hash: target.hash });
        }}
        onRefresh={refresh}
        onReaderRetry={() => {
          if (!readerPages.length) {
            resetReader();
          }
          if (readerTab() === "summary") {
            void summaryTask.run();
            return;
          }
          if (!summary()) {
            void summaryTask.run();
          }
          void readerTask.run();
        }}
        onReaderTab={(tab) => navigate({ tab: tab === "text" ? "transcript" : "summary" })}
        onDownload={(format) => void download(format)}
      />
    </openclaw-meetings-page>
  );
}
