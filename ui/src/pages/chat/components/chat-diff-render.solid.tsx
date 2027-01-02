import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSessionOptionalEnglish } from "../../../i18n/locales/en-chat-session-optional.ts";
import { registerChatToolLabelsEnglish } from "../../../i18n/locales/en-chat-tool-labels.ts";
import type { ToolCardOutcome } from "../../../lib/chat/chat-types.ts";
import {
  projectDiffCodeFolds,
  type DiffSyntaxFold,
  type DiffCodeFold,
} from "../../../lib/chat/session-diff-folds.ts";
import {
  diffLineChangeRanges,
  pairSessionDiffLines,
  type SessionSplitDiffRow,
} from "../../../lib/chat/session-diff-split.ts";
import type { DiffFilePaths, DiffLine } from "../../../lib/chat/tool-call-diff.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { DiffHighlightToken } from "./chat-diff-highlight.runtime.ts";
import { DiffStatChips } from "./chat-diff-stat.solid.tsx";

registerEnglishCatalog(registerChatToolLabelsEnglish);

registerEnglishCatalog(registerChatSessionOptionalEnglish);

export const DIFF_SKIP_MARKER = "⋯";

export function createDiffPresentation(props: {
  active?: boolean;
  syntaxActive?: boolean;
  onRequestSyntax?: () => void;
  lines: readonly DiffLine[];
  file: DiffFilePaths;
  rows?: readonly SessionSplitDiffRow[];
  wordDiffs?: boolean;
}) {
  const sourceLines = createMemo(() => props.lines);
  const [closed, setClosed] = createSignal<ReadonlySet<DiffLine>>((previous) => {
    const present = new Set(sourceLines());
    return new Set([...(previous ?? [])].filter((line) => present.has(line)));
  });
  const [pendingCollapse, setPendingCollapse] = createSignal<{
    source: { lines: readonly DiffLine[]; path: string; oldPath: string };
    functionsOnly: boolean;
  } | null>(null);
  const rows = createMemo(() => props.rows ?? pairSessionDiffLines(props.lines));
  const changes = createMemo(() =>
    props.wordDiffs === false ? null : diffLineChangeRanges(rows()),
  );
  const syntaxSource = createMemo(
    () => ({
      lines: sourceLines(),
      path: props.file.path,
      oldPath: props.file.oldPath ?? props.file.path,
    }),
    {
      equals: (previous, next) =>
        previous.lines === next.lines &&
        previous.path === next.path &&
        previous.oldPath === next.oldPath,
    },
  );
  type PreparedSyntax = {
    source: ReturnType<typeof syntaxSource>;
    highlighted: ReadonlyMap<DiffLine, DiffHighlightToken[]>;
    folds: readonly DiffSyntaxFold[];
  };
  const [syntax, setSyntax] = createSignal<PreparedSyntax | null>(null);
  function SyntaxLifetime() {
    return (
      <Show when={(props.syntaxActive ?? props.active) === false ? null : syntaxSource()} keyed>
        {(source) => {
          onSettled(() => {
            if (syntax()?.source === source) {
              return undefined;
            }
            let active = true;
            void import("./chat-diff-highlight.runtime.ts")
              .then(async ({ analyzeDiffSyntax }) => {
                if (!active) {
                  return;
                }
                const result = await analyzeDiffSyntax(source.lines, source.path, source.oldPath);
                if (active) {
                  setSyntax({ source, ...result });
                }
              })
              .catch(() => undefined);
            return () => {
              active = false;
            };
          });
          return null;
        }}
      </Show>
    );
  }
  const prepared = createMemo(() => {
    const result = syntax();
    return result?.source === syntaxSource() ? result : null;
  });
  const highlighted = createMemo(
    () => prepared()?.highlighted ?? new Map<DiffLine, DiffHighlightToken[]>(),
  );
  const syntaxFolds = createMemo(() => prepared()?.folds ?? []);
  const rendered = createMemo(() => {
    const result = new Map(highlighted());
    for (const [line, ranges] of changes() ?? []) {
      const parts: DiffHighlightToken[] = [];
      let offset = 0;
      let rangeIndex = 0;
      for (const token of highlighted().get(line) ?? [{ text: line.text, classes: "" }]) {
        const end = offset + token.text.length;
        let start = offset;
        while (start < end) {
          const range = ranges[rangeIndex];
          if (range && range.to <= start) {
            rangeIndex++;
            continue;
          }
          const changed = range && range.from <= start;
          const next = Math.min(end, range ? (changed ? range.to : range.from) : end);
          parts.push({
            text: token.text.slice(start - offset, next - offset),
            classes: [token.classes, changed ? "chat-diff__change--" + line.kind : ""]
              .filter(Boolean)
              .join(" "),
          });
          start = next;
        }
        offset = end;
      }
      result.set(line, parts);
    }
    return result;
  });
  const folds = createMemo(() => projectDiffCodeFolds(rows(), syntaxFolds()));
  const effectiveClosed = createMemo(() => {
    const pending = pendingCollapse();
    if (pending && prepared()?.source === pending.source) {
      return new Set(
        folds()
          .filter((fold) => !pending.functionsOnly || fold.function)
          .map((fold) => fold.key),
      );
    }
    return closed();
  });
  const visibility = createMemo(() => {
    const hidden = new Set<DiffLine>();
    const starts = new Map<DiffLine, DiffCodeFold>();
    const placeholders = new Map<DiffLine, DiffCodeFold>();
    const indices = new Map(props.lines.map((line, index) => [line, index]));
    const visibleRows: SessionSplitDiffRow[] = [];
    const rowPlaceholders = new Map<SessionSplitDiffRow, DiffCodeFold>();
    const closedKeys = effectiveClosed();
    let end = -1;
    let cursor = 0;
    for (let index = 0; index < rows().length; index++) {
      const row = rows()[index]!;
      const rowLines =
        row.kind === "span"
          ? [row.line]
          : [row.left, row.right].filter((line): line is DiffLine => Boolean(line));
      while (cursor < folds().length && folds()[cursor]!.from < index) {
        cursor++;
      }
      const fold = folds()[cursor]?.from === index ? folds()[cursor] : undefined;
      if (index <= end) {
        rowLines.forEach((line) => hidden.add(line));
        continue;
      }
      visibleRows.push(row);
      if (!fold) {
        continue;
      }
      rowLines.forEach((line) => starts.set(line, fold));
      if (closedKeys.has(fold.key)) {
        end = fold.to;
        const last = rowLines.reduce((a, b) => (indices.get(a)! > indices.get(b)! ? a : b));
        placeholders.set(last, fold);
        rowPlaceholders.set(row, fold);
      }
    }
    return {
      lines: props.lines.filter((line) => !hidden.has(line)),
      rows: visibleRows,
      starts,
      placeholders,
      rowPlaceholders,
    };
  });
  const toggle = (fold: DiffCodeFold) => {
    const base = effectiveClosed();
    setPendingCollapse(null);
    const next = new Set(base);
    if (next.has(fold.key)) {
      next.delete(fold.key);
    } else {
      next.add(fold.key);
    }
    setClosed(next);
  };
  return {
    SyntaxLifetime,
    visibility,
    closed: effectiveClosed,
    toggle,
    collapse: (functionsOnly: boolean) => {
      if (prepared()) {
        setPendingCollapse(null);
        setClosed(
          new Set(
            folds()
              .filter((fold) => !functionsOnly || fold.function)
              .map((fold) => fold.key),
          ),
        );
        return;
      }
      setPendingCollapse({ source: syntaxSource(), functionsOnly });
      props.onRequestSyntax?.();
    },
    expand: () => {
      setPendingCollapse(null);
      setClosed(new Set<DiffLine>());
    },
    renderLine: (line: DiffLine): JSX.Element => {
      const tokens = rendered().get(line);
      if (!tokens) {
        return line.text;
      }
      return tokens.map((token) => {
        if (!token.classes) {
          return token.text;
        }
        const span = document.createElement("span");
        span.className = token.classes;
        span.textContent = token.text;
        return span;
      });
    },
  };
}
export type DiffPresentation = ReturnType<typeof createDiffPresentation>;

export function DiffFoldToggle(props: { line: DiffLine; presentation: DiffPresentation }) {
  const fold = () => props.presentation.visibility().starts.get(props.line);
  return (
    <Show when={fold()}>
      {(current) => (
        <button
          type="button"
          class="session-diff__code-toggle"
          aria-label={t(
            props.presentation.closed().has(current().key)
              ? "chat.sessionDiff.expandCodeRegion"
              : "chat.sessionDiff.collapseCodeRegion",
            { line: String(props.line.lineNo ?? "") },
          )}
          aria-expanded={props.presentation.closed().has(current().key) ? "false" : "true"}
          onClick={() => props.presentation.toggle(current())}
        >
          <Icon
            name={props.presentation.closed().has(current().key) ? "chevronRight" : "chevronDown"}
          />
        </button>
      )}
    </Show>
  );
}
export function DiffFoldPlaceholder(props: { fold: DiffCodeFold; presentation: DiffPresentation }) {
  return (
    <button
      type="button"
      class="session-diff__code-placeholder"
      onClick={() => props.presentation.toggle(props.fold)}
    >
      <Icon name="chevronRight" />
      <span>{t("chat.sessionDiff.foldedLines", { count: String(props.fold.count) })}</span>
      <DiffStatChips stat={{ added: props.fold.added, removed: props.fold.removed }} />
    </button>
  );
}

export function DiffBlock(props: {
  lines: readonly DiffLine[];
  outcome?: ToolCardOutcome;
  renderSkip?: (line: DiffLine) => JSX.Element;
  file?: DiffFilePaths;
  presentation?: DiffPresentation;
}) {
  const initialPresentation = untrack(() => props.presentation);
  const presentation =
    initialPresentation ??
    createDiffPresentation({
      get lines() {
        return props.lines;
      },
      get file() {
        return props.file ?? { path: "" };
      },
    });
  const renderLine = presentation.renderLine;
  const hasLineNumbers = createMemo(() => props.lines.some((line) => line.lineNo !== undefined));
  return (
    <>
      {!initialPresentation && <presentation.SyntaxLifetime />}
      <div
        class="chat-diff code-highlight"
        role="figure"
        aria-label={t(
          (props.outcome ?? "succeeded") === "succeeded"
            ? "chat.toolCards.fileChanges"
            : "chat.toolCards.attemptedChanges",
        )}
      >
        <For each={presentation.visibility().lines}>
          {(line) => (
            <>
              <div
                class={["chat-diff__row", line.kind !== "ctx" && `chat-diff__row--${line.kind}`]}
              >
                {hasLineNumbers() && (
                  <span class="chat-diff__gutter">
                    {props.presentation &&
                      line.kind !== "skip" &&
                      presentation.visibility().starts.has(line) && (
                        <DiffFoldToggle line={line} presentation={presentation} />
                      )}
                    {line.kind === "skip" ? "" : (line.lineNo ?? "")}
                  </span>
                )}
                <span class="chat-diff__sign">
                  {line.kind === "add" ? "+" : line.kind === "del" ? "-" : ""}
                </span>
                <span class="chat-diff__text">
                  {line.kind === "skip"
                    ? (props.renderSkip?.(line) ?? line.text) || DIFF_SKIP_MARKER
                    : renderLine(line)}
                </span>
              </div>
              {presentation.visibility().placeholders.size > 0 && (
                <Show when={presentation.visibility().placeholders.get(line)}>
                  {(fold) => <DiffFoldPlaceholder fold={fold()} presentation={presentation} />}
                </Show>
              )}
            </>
          )}
        </For>
      </div>
    </>
  );
}
