import {
  createMemo,
  createSignal,
  createStore,
  Errored,
  latest,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import type { SessionsDiffResult } from "../../../../../packages/gateway-protocol/src/index.js";
import { nativeGatewaysCapability } from "../../../app/native-gateways.runtime.ts";
import { InlineAlert } from "../../../components/solid/inline-alert.tsx";
import "../../../styles/chat/session-diff-mobile.css";
import "../../../styles/session-panel-rail.css";
import "../../../components/tooltip.ts";
import { registerChatSessionOptionalEnglish } from "../../../i18n/locales/en-chat-session-optional.ts";
import {
  expandSessionDiffGap,
  splitSessionDiffFileText,
  type SessionDiffGapDirection,
} from "../../../lib/chat/session-diff-gaps.ts";
import {
  createDiffPairingBudget,
  pairSessionDiffLines,
  type SessionSplitDiffRow,
} from "../../../lib/chat/session-diff-split.ts";
import { parseSessionDiffPatch, type ParsedFilePatch } from "../../../lib/chat/session-diff.ts";
import type { DiffLine } from "../../../lib/chat/tool-call-diff.ts";
import { openEditor } from "../../../lib/editor-links.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { useVisiblePoll } from "../../../lib/reactive/visible-poll.ts";
import type { DiffPresentation } from "./chat-diff-render.solid.tsx";
import type { SessionDiffScope, SessionDiffProps } from "./chat-sidebar-content-types.ts";
import {
  SessionDiffMenu,
  type SessionDiffMenuAction,
  type SessionDiffDesktopMenuAction,
  type SessionDiffMenuData,
  type SessionDiffMenuDraft,
} from "./session-diff-menus.tsx";
import {
  loadSessionDiffPreferences,
  saveSessionDiffPreferences,
  type SessionDiffMode,
} from "./session-diff-preferences.ts";
import type { SessionDiffViewBindings } from "./session-diff-presentation.ts";
import { createSessionDiffPanelFrame, SessionDiffNativeGaps } from "./session-diff-result-view.tsx";
import { SessionDiffSyncMobile } from "./session-diff-sync-mobile.tsx";
import type { DiffValue, FileSource, FileView } from "./session-diff-types.ts";

registerEnglishCatalog(registerChatSessionOptionalEnglish);

const shellArgument = (value: string) =>
  /^[A-Za-z0-9_./:@+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

function samePairing(before: SessionSplitDiffRow[], after: SessionSplitDiffRow[]) {
  return (
    before.length === after.length &&
    before.every((row, index) => {
      const next = after[index]!;
      return row.kind === "span"
        ? next.kind === "span" && row.line === next.line
        : next.kind === "pair" && row.left === next.left && row.right === next.right;
    })
  );
}

export function SessionDiffPanel(props: SessionDiffProps) {
  const desktop = () => props.mobile === false;
  const mobile = () => props.mobile === true;
  const preferences = loadSessionDiffPreferences();
  const [value, setValue] = createSignal<DiffValue | null>(null);
  const collapseEntry = createMemo(
    () => ({
      desktop: desktop(),
      active: desktop() && props.active !== false,
      paths: value()?.views.map((view) => view.file.path) ?? [],
    }),
    {
      equals: (before, after) => before.desktop === after.desktop && before.active === after.active,
    },
  );
  const [collapsedFiles, setCollapsedFiles] = createStore<Record<string, true>>(
    (draft: Record<string, true>) => {
      const entry = collapseEntry();
      return entry.desktop && !entry.active
        ? draft
        : Object.fromEntries<true>(
            (entry.desktop ? entry.paths : []).map((path) => [`file:${path}`, true]),
          );
    },
    Object.create(null),
  );
  const isCollapsed = (path: string) => collapsedFiles[`file:${path}`] === true;
  const [menu, setMenu] = createSignal<SessionDiffMenuData | null>(null);
  const [scope, setScope] = createSignal<SessionDiffScope>((previous) => {
    const request = props.scopeRequest;
    return request?.owner === props.owner ? request.scope : (previous ?? { scope: "all" });
  });
  const [split, setSplit] = createSignal(preferences.split);
  const [wrap, setWrap] = createSignal(preferences.wrap);
  const [mobileWrap, setMobileWrap] = createSignal(true);
  const [mode, setMode] = createSignal<SessionDiffMode>(preferences.mode ?? "auto");
  const [wordDiffs, setWordDiffs] = createSignal(preferences.wordDiffs !== false);
  const [wide, setWide] = createSignal(false);
  const [selectedPath, setSelectedPath] = createSignal<string | null>(null);
  const [treeOpen, setTreeOpen] = createSignal(false);
  const [treeSearchOpen, setTreeSearchOpen] = createSignal(false);
  const [treeQuery, setTreeQuery] = createSignal("");
  const [motionInstant, setMotionInstant] = createSignal(false);
  let treeSearch: HTMLInputElement | undefined;
  let treeSearchTrigger: HTMLButtonElement | undefined;
  const fileElements = new Map<string, HTMLElement>();
  const fileToggles = new Map<string, () => HTMLButtonElement | undefined>();
  const effectiveSplit: SessionDiffViewBindings["effectiveSplit"] = (file) =>
    desktop()
      ? mode() === "split" ||
        (mode() === "auto" && wide() && file.additions > 0 && file.deletions > 0)
      : split();
  function savePreferences(next: Partial<typeof preferences>) {
    saveSessionDiffPreferences({
      split: split(),
      wrap: wrap(),
      mode: mode(),
      wordDiffs: wordDiffs(),
      ...next,
    });
  }
  const requestTarget = createMemo(
    () => ({ loader: props.loader, owner: props.owner, scope: scope() }),
    {
      equals: (before, after) =>
        before.loader === after.loader &&
        before.owner === after.owner &&
        before.scope === after.scope,
    },
  );
  const [reload, setReload] = createSignal<{
    target: ReturnType<typeof requestTarget>;
    result?: SessionsDiffResult;
  } | null>(null);
  const [computing, setComputing] = createSignal(false);
  const request = createMemo(() => {
    const initialRequest = { target: requestTarget(), reload: reload(), deferred: false };
    let active = true;
    onCleanup(() => {
      active = false;
    });
    queueMicrotask(() => {
      void loadRequest(
        initialRequest,
        () => active,
        initialRequest.reload?.target === initialRequest.target,
      );
    });
    return initialRequest;
  });
  const [settledRead, setSettledRead] = createSignal<{
    request: ReturnType<typeof request>;
    error: { error: unknown } | null;
  }>();
  const readStatus = () => {
    const settled = settledRead();
    return settled?.request === request() ? settled.error : undefined;
  };
  const presentationScope = createMemo(
    () => ({ owner: props.owner, scope: scope(), available: Boolean(props.loader) }),
    {
      equals: (before, after) =>
        before.owner === after.owner &&
        before.scope === after.scope &&
        before.available === after.available,
    },
  );
  const awaitingDestination = () => {
    const destination = presentationScope();
    const current = value();
    return (
      destination.available &&
      (current?.owner !== destination.owner || current.scope !== destination.scope)
    );
  };
  const syncData = createMemo(() => {
    const current = value();
    const { root, branch } = current?.owner === props.owner ? current.result : {};
    return root && branch
      ? {
          root,
          branch,
          command: `git fetch ${shellArgument(root)} ${shellArgument(branch)} && git checkout FETCH_HEAD`,
        }
      : null;
  });
  const renderMobileSync = () => <SessionDiffSyncMobile data={syncData()} />;
  const [gapRevision, setGapRevision] = createSignal(0);
  const sourceGapRevisions = new WeakMap<
    FileSource,
    readonly [() => number, (update: (value: number) => number) => void]
  >();
  function getSourceGapRevisionPair(source: FileSource) {
    let pair = sourceGapRevisions.get(source);
    if (!pair) {
      const [read, write] = createSignal(0);
      pair = [read, write] as const;
      sourceGapRevisions.set(source, pair);
    }
    return pair;
  }
  const sourceGapRevision = (source: FileSource) => getSourceGapRevisionPair(source)[0]();
  function bumpGapRevision(source: FileSource) {
    getSourceGapRevisionPair(source)[1]((revision) => revision + 1);
    setGapRevision((revision) => revision + 1);
  }
  type CachedPairedRows = {
    lines: readonly DiffLine[];
    budgetBefore: number;
    cost: number;
    exhausted: boolean;
    rows: SessionSplitDiffRow[];
  };
  const pairingCache = new WeakMap<FileSource, CachedPairedRows>();
  const pairedRows = createMemo(() => {
    gapRevision();
    const budget = createDiffPairingBudget();
    const result = new Map<FileView, SessionSplitDiffRow[]>();
    for (const view of value()?.views ?? []) {
      if (isCollapsed(view.file.path)) {
        continue;
      }
      const lines = view.source.parsed?.lines ?? [];
      const cached = pairingCache.get(view.source);
      if (
        cached &&
        cached.lines === lines &&
        ((!cached.exhausted && budget.remaining >= cached.cost) ||
          cached.budgetBefore === budget.remaining)
      ) {
        budget.remaining -= cached.cost;
        if (cached.exhausted) {
          budget.exhausted = true;
        }
        result.set(view, cached.rows);
        continue;
      }
      const budgetBefore = budget.remaining;
      const previouslyExhausted = budget.exhausted;
      budget.exhausted = false;
      const next = pairSessionDiffLines(lines, budget);
      const rows = cached?.lines === lines && samePairing(cached.rows, next) ? cached.rows : next;
      const exhausted = budget.exhausted;
      budget.exhausted = previouslyExhausted || exhausted;
      pairingCache.set(view.source, {
        lines,
        budgetBefore,
        cost: budgetBefore - budget.remaining,
        exhausted,
        rows,
      });
      result.set(view, rows);
    }
    return result;
  });
  const codePresentations = new Map<string, DiffPresentation>();
  const fileTextCache = new WeakMap<FileSource, Promise<string[] | null>>();
  const unavailableFileText = new WeakSet<FileSource>();
  const expandingGaps = new WeakSet<DiffLine>();
  let disposed = false;
  const nativeGateways = nativeGatewaysCapability();
  onSettled(() => {
    const unsubscribe = nativeGateways?.subscribe(() => setMenu(null));
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  });

  useVisiblePoll(500, () => void loadRequest(latest(request)), {
    enabled: () => computing() && props.active !== false,
  });
  async function loadRequest(
    initialRequest: ReturnType<typeof request>,
    isActive: () => boolean = () => true,
    refresh = false,
  ) {
    const isCurrent = () => !disposed && isActive() && initialRequest === latest(request);
    if (!isCurrent()) {
      return;
    }
    const { target, reload: requestedReload } = initialRequest;
    const { loader, owner, scope: requestedScope } = target;
    if (!loader) {
      setComputing(false);
      setValue(null);
      setSettledRead({ request: initialRequest, error: null });
      return;
    }
    if (latest(() => props.active) === false || document.visibilityState === "hidden") {
      setComputing(true);
      initialRequest.deferred = true;
      setSettledRead({ request: initialRequest, error: null });
      return;
    }
    if (initialRequest.deferred) {
      setReload({ target });
      return;
    }
    setComputing(false);
    try {
      const result =
        (requestedReload?.target === target ? requestedReload.result : undefined) ??
        (await (refresh ? loader(target.scope, { refresh: true }) : loader(target.scope)));
      if (!isCurrent()) {
        return;
      }
      if (result.computing) {
        setComputing(true);
        return;
      }
      const previous = value();
      const reusable =
        previous?.owner === owner &&
        JSON.stringify(previous.scope) === JSON.stringify(requestedScope)
          ? previous.views
          : [];
      const reusableByPath = new Map(reusable.map((view) => [view.file.path, view]));
      const createLazySource = (patch: string | undefined): FileSource => {
        let ready = !patch;
        let cached: ParsedFilePatch | null = null;
        return {
          get hasParsed() {
            return ready;
          },
          get parsed() {
            if (!ready) {
              ready = true;
              cached = patch
                ? parseSessionDiffPatch(patch, (count) =>
                    t("chat.sessionDiff.unmodifiedLines", { count: String(count) }),
                  )
                : null;
            }
            return cached;
          },
          set parsed(next: ParsedFilePatch | null) {
            ready = true;
            cached = next;
          },
        };
      };
      const views = result.files.map((file) => {
        const prior = reusableByPath.get(file.path);
        const reuse =
          prior &&
          prior.file.oldPath === file.oldPath &&
          prior.file.patch === file.patch &&
          prior.file.binary === file.binary &&
          prior.file.truncated === file.truncated;
        return {
          file,
          source: reuse ? prior.source : createLazySource(file.patch),
        };
      });
      const currentPaths = new Set(views.map((view) => view.file.path));
      setCollapsedFiles((paths) => {
        for (const key of Object.keys(paths)) {
          if (!currentPaths.has(key.slice("file:".length))) {
            delete paths[key];
          }
        }
        for (const view of desktop() ? views : []) {
          if (!reusableByPath.has(view.file.path)) {
            paths[`file:${view.file.path}`] = true;
          }
        }
      });
      setValue({ owner, scope: requestedScope, result, views });
      if (!currentPaths.has(selectedPath() ?? "")) {
        setSelectedPath(null);
      }
      props.onResult?.({ owner, scope: requestedScope, result });
      setSettledRead({ request: initialRequest, error: null });
    } catch (error) {
      if (isCurrent()) {
        setSettledRead({ request: initialRequest, error: { error } });
      }
    }
  }
  const loadDiff = () => setReload({ target: requestTarget() });
  function jumpToFile(path: string) {
    setMotionInstant(true);
    setSelectedPath(path);
    setCollapsedFiles((paths) => {
      delete paths[`file:${path}`];
    });
    onSettled(() => {
      fileElements.get(path)?.scrollIntoView({ block: "start" });
      fileToggles.get(path)?.()?.focus({ preventScroll: true });
    });
  }
  function toggleFile(path: string) {
    const collapsing = !isCollapsed(path);
    const element = fileElements.get(path);
    const readingAbove =
      collapsing &&
      element &&
      element.getBoundingClientRect().top <
        (element.parentElement?.getBoundingClientRect().top ?? 0);
    setCollapsedFiles((paths) => {
      const key = `file:${path}`;
      if (paths[key]) {
        delete paths[key];
      } else {
        paths[key] = true;
      }
    });
    if (readingAbove) {
      onSettled(() => {
        element.scrollIntoView({ block: "start" });
      });
    }
  }
  const collapseAll = () => {
    setMotionInstant(true);
    setCollapsedFiles(() =>
      Object.fromEntries<true>(
        (value()?.views ?? []).map(({ file }) => [`file:${file.path}`, true]),
      ),
    );
  };
  function toggleTree() {
    const next = !treeOpen();
    setTreeOpen(next);
    if (!next) {
      setTreeSearchOpen(false);
      setTreeQuery("");
    }
  }
  function searchTree() {
    setTreeOpen(true);
    setTreeSearchOpen(true);
    onSettled(() => treeSearch?.focus());
  }
  function openAnchoredMenu(
    event: Event,
    draft: SessionDiffMenuDraft,
    placement: "bottom-end" | "bottom-start" | "top-start" = "bottom-end",
  ) {
    event.stopPropagation();
    const trigger = event.currentTarget;
    if (!(trigger instanceof HTMLElement)) {
      return;
    }
    setMenu({
      ...draft,
      ...(draft.kind === "scope" ? { placement } : {}),
      trigger,
    });
  }
  function handleMenuAction(action: SessionDiffMenuAction | SessionDiffDesktopMenuAction) {
    switch (action.kind) {
      case "toggle-file":
        toggleFile(action.path);
        return;
      case "collapse-code":
      case "collapse-functions":
        codePresentations.get(action.path)?.collapse(action.kind === "collapse-functions");
        return;
      case "expand-code":
        codePresentations.get(action.path)?.expand();
        return;
      case "collapse-all":
        collapseAll();
        return;
      case "expand-all":
        setMotionInstant(true);
        setCollapsedFiles(() => Object.create(null));
        return;
      case "toggle-wrap": {
        if (mobile()) {
          setMobileWrap((current) => !current);
          return;
        }
        const next = !wrap();
        setWrap(next);
        savePreferences({ wrap: next });
        return;
      }
      case "toggle-split": {
        const next = !split();
        setSplit(next);
        savePreferences({ split: next });
        return;
      }
      case "mode":
        setMode(action.value);
        savePreferences({ mode: action.value });
        return;
      case "toggle-word-diffs": {
        const next = !wordDiffs();
        setWordDiffs(next);
        savePreferences({ wordDiffs: next });
        return;
      }
      case "jump":
        jumpToFile(action.path);
        return;
      case "open-file-view":
        props.openFileView?.(action.path, action.view);
        return;
      case "sync": {
        if (mobile()) {
          if (syncData() && props.onOpenMobilePage) {
            props.onOpenMobilePage(
              {
                key: "session-diff-sync",
                title: t("chat.sessionDiff.syncLocally"),
                render: renderMobileSync,
              },
              action.trigger,
            );
          }
          return;
        }
        setMenu({ kind: "sync", ...action.data, trigger: action.trigger });
        return;
      }
      case "scope":
        if (JSON.stringify(action.value) !== JSON.stringify(scope())) {
          setScope(action.value);
        }
        return;
      case "open-file":
        void props.openFile?.(action.path);
        return;
      case "reveal-file":
        props.revealFile?.(action.path);
        return;
      case "open-editor":
        openEditor(action.editor, action.path);
    }
  }
  function canExpandGaps(view: FileView) {
    gapRevision();
    return (
      scope().scope !== "commit" &&
      Boolean(props.loadFileText) &&
      view.file.binary !== true &&
      view.source.parsed !== null &&
      !view.source.parsed.truncated &&
      !unavailableFileText.has(view.source)
    );
  }
  function loadFileLines(view: FileView) {
    const cached = fileTextCache.get(view.source);
    if (cached) {
      return cached;
    }
    const load = props.loadFileText;
    const result = load
      ? load(view.file.path)
          .then((text) => (text === null ? null : splitSessionDiffFileText(text)))
          .catch(() => null)
      : Promise.resolve(null);
    fileTextCache.set(view.source, result);
    return result;
  }
  async function expandGap(view: FileView, line: DiffLine, direction: SessionDiffGapDirection) {
    const parsed = view.source.parsed;
    const loader = props.loader;
    if (!parsed || !line.gap || !loader || !canExpandGaps(view) || expandingGaps.has(line)) {
      return;
    }
    expandingGaps.add(line);
    try {
      const requestedScope = scope();
      const currentRequest = request();
      const isCurrent = () =>
        !disposed && request() === currentRequest && Boolean(value()?.views.includes(view));
      let freshResult: SessionsDiffResult;
      try {
        freshResult = await loader(requestedScope, { refresh: true });
      } catch {
        return;
      }
      if (!isCurrent()) {
        return;
      }
      if (freshResult.computing) {
        loadDiff();
        return;
      }
      const freshFile = freshResult.files.find((file) => file.path === view.file.path);
      if (!freshFile || freshFile.patch !== view.file.patch) {
        fileTextCache.delete(view.source);
        setReload({ target: requestTarget(), result: freshResult });
        return;
      }
      const fileLines = await loadFileLines(view);
      if (!isCurrent() || !parsed.lines.includes(line) || view.source.expandedGaps?.has(line)) {
        return;
      }
      const expanded =
        fileLines &&
        expandSessionDiffGap(parsed.lines, line.gap, fileLines, direction, (count) =>
          t("chat.sessionDiff.unmodifiedLines", { count: String(count) }),
        );
      if (expanded) {
        if (desktop()) {
          const before = new Set(parsed.lines);
          const inserted = new Set(expanded.filter((entry) => !before.has(entry)));
          const index = parsed.lines.indexOf(line);
          view.source.expandedGaps ??= new Map();
          view.source.expandedGaps.set(line, inserted);
          parsed.lines = [...expanded.slice(0, index), line, ...expanded.slice(index)];
        } else {
          parsed.lines = expanded;
        }
      } else {
        unavailableFileText.add(view.source);
      }
      bumpGapRevision(view.source);
    } finally {
      expandingGaps.delete(line);
    }
  }
  function scopeTitle(result?: SessionsDiffResult) {
    const currentScope = scope();
    if (currentScope.scope === "uncommitted") {
      return t("chat.sessionDiff.uncommitted");
    }
    if (currentScope.scope === "commit") {
      const commit = result?.commits?.find((entry) => entry.sha === currentScope.commit);
      return commit ? `${commit.sha} ${commit.subject}` : currentScope.commit;
    }
    return t("chat.sessionDiff.allChanges");
  }
  function collapseGap(view: FileView, line: DiffLine) {
    const inserted = view.source.expandedGaps?.get(line);
    const source = view.source;
    if (inserted && source.parsed) {
      source.parsed.lines = source.parsed.lines.filter((entry) => !inserted.has(entry));
      source.expandedGaps?.delete(line);
      bumpGapRevision(source);
    }
  }
  function registerPresentation(path: string, presentation: DiffPresentation) {
    codePresentations.set(path, presentation);
    return () => {
      fileElements.delete(path);
      fileToggles.delete(path);
      if (codePresentations.get(path) === presentation) {
        codePresentations.delete(path);
      }
    };
  }
  const viewBindings: SessionDiffViewBindings = {
    loading: () =>
      Boolean(props.loader) &&
      (readStatus() === undefined || (readStatus() === null && awaitingDestination())),
    props,
    desktop,
    mobile,
    collapsedFiles,
    isCollapsed,
    scope,
    split,
    wrap,
    mobileWrap,
    mode,
    wordDiffs,
    selectedPath,
    treeOpen,
    treeSearchOpen,
    treeQuery,
    motionInstant,
    value,
    syncData,
    gapRevision,
    sourceGapRevision,
    pairedRows,
    effectiveSplit,
    toggleFile,
    toggleTree,
    searchTree,
    jumpToFile,
    openAnchoredMenu,
    handleMenuAction,
    scopeTitle,
    loadDiff,
    expandGap,
    canExpandGaps,
    collapseGap,
    registerPresentation,
    registerFileElement: (path, element, toggle) => {
      fileElements.set(path, element);
      fileToggles.set(path, toggle);
    },
    setTreeSearch: (element) => {
      treeSearch = element;
    },
    setTreeSearchTrigger: (element) => {
      treeSearchTrigger = element;
    },
    setTreeQuery,
    setWide,
    closeTreeSearch: () => {
      setTreeQuery("");
      setTreeSearchOpen(false);
      onSettled(() => {
        treeSearchTrigger?.focus({ preventScroll: true });
      });
    },
    refreshCollapsed: () => {
      collapseAll();
      loadDiff();
    },
    renderMobileSync,
  };
  const { Panel, Result } = createSessionDiffPanelFrame(
    viewBindings,
    setMotionInstant,
    awaitingDestination,
  );
  const raiseReadFailure = (error: unknown): never => {
    throw error;
  };
  let panel!: HTMLElement;
  return (
    <openclaw-session-diff
      ref={(element) => (panel = element)}
      role="region"
      aria-label={t("chat.sessionDiff.title")}
      tabindex={-1}
    >
      <Show when={!desktop()}>
        <SessionDiffNativeGaps
          value={value}
          refresh={() => setGapRevision((revision) => revision + 1)}
        />
      </Show>
      <Panel>
        <Show when={readStatus()} fallback={<Result />}>
          {(failed) => (
            <Errored
              fallback={(error, reset) => (
                <InlineAlert
                  tone="danger"
                  action={
                    <button
                      class="btn btn--sm"
                      type="button"
                      disabled={!props.loader}
                      onClick={() => {
                        panel.focus({ preventScroll: true });
                        loadDiff();
                        reset();
                      }}
                    >
                      {t("common.retry")}
                    </button>
                  }
                >
                  {formatUiError(error())}
                </InlineAlert>
              )}
            >
              {raiseReadFailure(failed().error)}
            </Errored>
          )}
        </Show>
      </Panel>
      <Show when={menu()} keyed>
        {(current) => (
          <SessionDiffMenu
            menu={current}
            onAction={handleMenuAction}
            onClose={() => setMenu(null)}
          />
        )}
      </Show>
    </openclaw-session-diff>
  );
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-session-diff": HTMLAttributes<HTMLElement>;
    }
  }
}
