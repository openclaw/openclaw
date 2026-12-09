import "../../styles/logs.css";
import type { LogsTailResult } from "@openclaw/gateway-protocol";
import { createMemo, createSignal, createStore, onSettled } from "solid-js";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { ShellLayoutBoundary } from "../../app/shell-layout-traits-solid.tsx";
import {
  beginPanelRefresh,
  completePanelRefresh,
  createPanelRefreshStatus,
  failPanelRefresh,
} from "../../components/panel-refresh-status-state.ts";
import { downloadTextFile } from "../../lib/download.ts";
import { isMissingOperatorReadScopeError } from "../../lib/gateway-errors.ts";
import { formatMissingOperatorReadScopeMessage } from "../../lib/permission-error.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { DEFAULT_LOG_LEVEL_FILTERS, parseLogLine, type LogLevel } from "./log-lines.ts";
import {
  LogsView,
  type LogRow,
  type LogsReadCompletion,
  type LogsReaderGeometry,
  type LogsReaderViewport,
} from "./view.tsx";

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-logs-page": HTMLAttributes<HTMLElement>;
    }
  }
}

const LOG_BUFFER_LIMIT = 2000;
const LOGS_POLL_INTERVAL_MS = 2000;

type SavedLogsReader = {
  scopeKey: number;
  file: string;
  bootId: string | undefined;
  cursor: number;
  raw: string;
  rowsAfter: number;
  withinRow: number;
  geometry?: LogsReaderGeometry;
};

const savedReaders = new Map<string, SavedLogsReader>();
const SAVED_READER_LIMIT = 32;

export function renderSolid() {
  return (
    <ShellLayoutBoundary traits={{ logsPage: true, toolbarHeader: true, settingsWorkspace: true }}>
      <LogsPage />
    </ShellLayoutBoundary>
  );
}

function LogsPage() {
  const context = useApplication();
  const historyEntries = context.historyEntries;
  const historyEntryKey = historyEntries?.currentKey() ?? null;
  let pendingReader = historyEntryKey ? savedReaders.get(historyEntryKey) : undefined;
  const [status, setStatus] = createSignal(createPanelRefreshStatus(), { ownedWrite: true });
  const [file, setFile] = createSignal<string | null>(null, { ownedWrite: true });
  // Keep chronological indexes while overwriting only the slots evicted by this receipt.
  const [slots, setSlots] = createStore<LogRow[]>([], { shallow: true });
  const [firstSlot, setFirstSlot] = createSignal(0, { ownedWrite: true });
  const entries = createMemo(() => {
    const staticStart = firstSlot();
    return {
      length: slots.length,
      at: (index: number) => slots[(staticStart + index) % LOG_BUFFER_LIMIT],
    };
  });
  function retainEntries(added: LogRow[], reset: boolean) {
    const start = reset ? 0 : firstSlot();
    const count = reset ? 0 : slots.length;
    const overflow = Math.max(0, count + added.length - LOG_BUFFER_LIMIT);
    setSlots((draft) => {
      if (reset) {
        draft.length = 0;
      }
      for (let i = 0; i < added.length; i++) {
        draft[(start + count + i) % LOG_BUFFER_LIMIT] = added[i]!;
      }
    });
    setFirstSlot((start + overflow) % LOG_BUFFER_LIMIT);
    return overflow > 0;
  }
  const [filterText, setFilterText] = createSignal("");
  const [levelFilters, setLevelFilters] = createStore<Record<LogLevel, boolean>>({
    ...DEFAULT_LOG_LEVEL_FILTERS,
  });
  const [autoFollow, setAutoFollow] = createSignal(!pendingReader);
  const [truncated, setTruncated] = createSignal(false, { ownedWrite: true });
  const [completion, setCompletion] = createSignal<LogsReadCompletion | null>(null, {
    ownedWrite: true,
  });
  let cursor: number | null = null;
  let cursorBootId: string | undefined;
  let cursorScopeKey: number | undefined;
  let request:
    | (LogsReadCompletion & {
        controller: AbortController;
        resolve: (status: ReturnType<typeof createPanelRefreshStatus> | null) => void;
      })
    | null = null;
  let disposed = false;
  let stream: HTMLElement | undefined;
  let scrollToEnd: (() => void) | undefined;
  let readerViewport: LogsReaderViewport | undefined;
  let nextRowId = 0;

  function cancelReaderRestore() {
    pendingReader = undefined;
    readerViewport?.cancelRestore();
  }

  function setReaderFollow(enabled: boolean) {
    cancelReaderRestore();
    setAutoFollow(enabled);
    if (enabled) {
      scrollToEnd?.();
    }
  }

  const cancelRequest = () => {
    request?.controller.abort();
    request?.resolve(null);
    request = null;
    setCompletion(null);
  };
  const polling = useVisiblePoll(LOGS_POLL_INTERVAL_MS, () => void loadLogs({ quiet: true }));
  const gateway = useGatewayPage({
    getGateway: () => context.gateway,
    onIdentityChange: () => {
      cursor = null;
      cursorBootId = undefined;
      cursorScopeKey = undefined;
      setStatus(createPanelRefreshStatus());
      setFile(null);
      retainEntries([], true);
      setTruncated(false);
    },
    invalidateRequests: cancelRequest,
    onSnapshot: () => {
      if (gateway.connected && gateway.client !== null) {
        polling.start();
      } else {
        polling.stop();
      }
    },
    ensureInitialData: (change) => {
      const quiet = !change.identityChanged && status().hasLoaded;
      const restoringReader = pendingReader !== undefined;
      // A same-Gateway reconnect resumes the cursor; a full window costs a busy Gateway one
      // file read and redaction pass per reconnect.
      void loadLogs({ reset: !quiet || cursor === null, quiet }).then((current) => {
        if (current && !quiet && !restoringReader) {
          scrollToEnd?.();
        }
      });
    },
  });

  async function loadLogs(options: { reset?: boolean; quiet?: boolean } = {}): Promise<boolean> {
    const scope = gateway.capture();
    const source = gateway.gateway;
    if (!scope || context.gateway !== source || (request && !options.reset)) {
      return false;
    }
    cancelRequest();
    if (!hasOperatorReadAccess(gateway.snapshot?.hello?.auth ?? null)) {
      // The Gateway refuses logs.tail without operator.read; show that denial without the call.
      retainEntries([], true);
      setTruncated(false);
      setStatus({
        ...createPanelRefreshStatus(),
        error: formatMissingOperatorReadScopeMessage("logs"),
      });
      return false;
    }
    const result = Promise.withResolvers<ReturnType<typeof createPanelRefreshStatus> | null>();
    const current = { controller: new AbortController(), quiet: Boolean(options.quiet), ...result };
    request = current;
    setCompletion(current);
    setStatus((previous) => beginPanelRefresh(previous, { clearError: !options.quiet }));
    const bootId = gateway.snapshot?.hello?.server?.bootId;
    const resetCursor = options.reset || bootId !== cursorBootId;
    const previousCursor = resetCursor ? null : cursor;
    const previousFile = file();
    const isCurrent = () =>
      !disposed && request === current && context.gateway === source && gateway.isCurrent(scope);
    let accepted: ReturnType<typeof createPanelRefreshStatus> | null = null;
    try {
      const tail = (nextCursor?: number) =>
        scope.client.request<LogsTailResult>(
          "logs.tail",
          { cursor: nextCursor, limit: 500, maxBytes: 250_000 },
          { signal: current.controller.signal },
        );
      let payload = await tail(previousCursor ?? undefined);
      if (!isCurrent()) {
        return false;
      }
      // Cursors belong to one server boot and file. Finish the reset before publishing a new source.
      const sourceChanged = !resetCursor && previousFile !== null && payload.file !== previousFile;
      if (sourceChanged) {
        payload = await tail();
        if (!isCurrent()) {
          return false;
        }
      }
      const nextEntries = payload.lines.map((line, i) => ({
        ...parseLogLine(line),
        id: nextRowId + i,
      }));
      const reset = resetCursor || sourceChanged || payload.reset || previousCursor === null;
      const evicted = retainEntries(nextEntries, reset);
      nextRowId += nextEntries.length;
      // Truncation belongs to the displayed history until a complete tail replaces it.
      setTruncated(Boolean(payload.truncated) || (!reset && truncated()) || evicted);
      cursor = payload.cursor;
      cursorBootId = bootId;
      cursorScopeKey = gatewayPresentationScope(source).key;
      setFile(payload.file);
      accepted = completePanelRefresh();
      setStatus(accepted);
      const saved = pendingReader;
      if (saved) {
        const sameSource =
          saved.scopeKey === cursorScopeKey &&
          saved.file === payload.file &&
          saved.bootId === bootId &&
          !payload.reset;
        if (!sameSource || payload.cursor >= saved.cursor || payload.lines.length === 0) {
          await Promise.resolve();
          if (pendingReader === saved && isCurrent()) {
            pendingReader = undefined;
            const replayed = entries();
            const index = replayed.length - 1 - saved.rowsAfter;
            const row =
              sameSource && payload.cursor === saved.cursor && index >= 0
                ? replayed.at(index)
                : undefined;
            if (row?.raw === saved.raw && readerViewport) {
              readerViewport.restoreAnchor(row.id, saved.withinRow, saved.geometry);
            } else {
              setReaderFollow(true);
            }
          }
        }
      }
      return true;
    } catch (error) {
      if (!isCurrent()) {
        return false;
      }
      if (isMissingOperatorReadScopeError(error)) {
        retainEntries([], true);
        setTruncated(false);
        const failed = failPanelRefresh(createPanelRefreshStatus(), error, gateway.snapshot);
        accepted = failed.error
          ? { ...failed, error: formatMissingOperatorReadScopeMessage("logs") }
          : failed;
      } else {
        accepted = failPanelRefresh(status(), error, gateway.snapshot);
      }
      setStatus(accepted);
      return false;
    } finally {
      if (request === current) {
        current.resolve(accepted);
        request = null;
      }
    }
  }

  onSettled(() => {
    const resetContentScroll = () => {
      const content = stream?.closest<HTMLElement>(".content");
      if (content) {
        content.scrollTop = 0;
        content.scrollLeft = 0;
      }
    };
    resetContentScroll();
    const frame = requestAnimationFrame(resetContentScroll);
    function onBeforeHistoryNavigation({ departingKey }: { departingKey: string | null }) {
      if (!departingKey || departingKey !== historyEntryKey || pendingReader) {
        return;
      }
      savedReaders.delete(departingKey);
      const anchor = !autoFollow() && readerViewport?.readAnchor();
      const logFile = file();
      const currentRows = entries();
      const first = anchor && currentRows.at(0);
      if (!anchor || !first || !logFile || cursor === null || cursorScopeKey === undefined) {
        return;
      }
      savedReaders.set(departingKey, {
        scopeKey: cursorScopeKey,
        file: logFile,
        bootId: cursorBootId,
        cursor,
        raw: anchor.raw,
        rowsAfter: first.id + currentRows.length - 1 - anchor.id,
        withinRow: anchor.withinRow,
        geometry: anchor.geometry,
      });
      if (savedReaders.size > SAVED_READER_LIMIT) {
        const oldest = savedReaders.keys().next();
        if (!oldest.done) {
          savedReaders.delete(oldest.value);
        }
      }
    }
    const stopHistory = historyEntries?.subscribeBeforeNavigation(onBeforeHistoryNavigation);
    return () => {
      stopHistory?.();
      disposed = true;
      request?.controller.abort();
      request?.resolve(null);
      request = null;
      cancelAnimationFrame(frame);
    };
  });

  return (
    <openclaw-logs-page>
      <LogsView
        completion={completion()}
        refreshDisabled={!gateway.connected}
        status={status()}
        file={file()}
        entries={entries()}
        filterText={filterText()}
        levelFilters={levelFilters}
        autoFollow={autoFollow()}
        truncated={truncated()}
        onStreamRef={(element, scroll, reader) => {
          stream = element;
          scrollToEnd = scroll;
          readerViewport = reader;
        }}
        onReaderInput={() => {
          pendingReader = undefined;
        }}
        onFilterTextChange={(value) => {
          cancelReaderRestore();
          setFilterText(value);
        }}
        onLevelToggle={(level, enabled) => {
          cancelReaderRestore();
          setLevelFilters((draft) => {
            draft[level] = enabled;
          });
        }}
        onToggleAutoFollow={setReaderFollow}
        onRefresh={() => {
          cancelReaderRestore();
          void loadLogs({ reset: true }).then((current) => {
            if (current) {
              scrollToEnd?.();
            }
          });
        }}
        onExport={(lines, label) => {
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
          downloadTextFile(`openclaw-logs-${label}-${stamp}.log`, `${lines.join("\n")}\n`);
        }}
      />
    </openclaw-logs-page>
  );
}
