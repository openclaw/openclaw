import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { SessionsDiffResult } from "../../../../../packages/gateway-protocol/src/index.js";
import { localEditorFilePath } from "../../../app/native-editor-locality.runtime.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { createTextOverflow } from "../../../components/solid/text-overflow.ts";
import { registerChatSessionOptionalEnglish } from "../../../i18n/locales/en-chat-session-optional.ts";
import { pairSessionDiffLines } from "../../../lib/chat/session-diff-split.ts";
import type { DiffLine } from "../../../lib/chat/tool-call-diff.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { createIntersectionObserver } from "../../../lib/reactive/observers.ts";
import { AttachmentFileIcon } from "./chat-attachment-file-icon-solid.tsx";
import { createDiffPresentation } from "./chat-diff-render.solid.tsx";
import { DiffStatChips } from "./chat-diff-stat.solid.tsx";
import { FileDisclosure } from "./file-disclosure.tsx";
import { SessionDiffOpenIcon } from "./session-diff-icons.tsx";
import type { SessionDiffViewBindings } from "./session-diff-presentation.ts";
import { FILE_STATUS_LABELS, diffStat, splitPath } from "./session-diff-presentation.ts";
import { SessionDiffFileBody } from "./session-diff-render.tsx";
import { ReviewFilename } from "./session-diff-tree.tsx";
import type { FileView } from "./session-diff-types.ts";

registerEnglishCatalog(registerChatSessionOptionalEnglish);

export function createSessionDiffFileView(bindings: SessionDiffViewBindings) {
  const {
    props,
    desktop,
    mobile,
    isCollapsed,
    wordDiffs,
    selectedPath,
    motionInstant,
    sourceGapRevision,
    pairedRows,
    effectiveSplit,
    toggleFile,
    openAnchoredMenu,
    expandGap,
    canExpandGaps,
    collapseGap,
    registerPresentation,
    registerFileElement,
  } = bindings;
  function Gap(gapProps: { view: FileView; line: DiffLine }): JSX.Element {
    const gap = () => gapProps.line.gap;
    const chunkCount = () => (gap()!.count <= 25 ? gap()!.count : 20);
    const expanded = () => {
      sourceGapRevision(gapProps.view.source);
      return gapProps.view.source.expandedGaps?.get(gapProps.line);
    };
    const label = () => {
      const count = gap()?.count;
      if (count === undefined) {
        return gapProps.line.text;
      }
      return t(
        expanded()
          ? count === 1
            ? "chat.sessionDiff.collapseContextLine"
            : "chat.sessionDiff.collapseContext"
          : count === 1
            ? "chat.sessionDiff.unmodifiedLine"
            : "chat.sessionDiff.unmodifiedLines",
        { count: String(count) },
      );
    };
    const ContextText = () => (
      <>
        <span aria-hidden="true">···</span>
        <span class="session-diff__context-full">{label()}</span>
        <Show when={gap()}>
          {(context) => (
            <span class="session-diff__context-short" aria-hidden="true">
              {t(
                context().count === 1
                  ? "chat.sessionDiff.contextLine"
                  : "chat.sessionDiff.contextLines",
                { count: String(context().count) },
              )}
            </span>
          )}
        </Show>
      </>
    );
    return (
      <Show
        when={gap() && canExpandGaps(gapProps.view)}
        fallback={
          desktop() ? (
            <span class="session-diff__context-label" title={label()} aria-label={label()}>
              <ContextText />
            </span>
          ) : (
            gapProps.line.text
          )
        }
      >
        {desktop() ? (
          <button
            class="session-diff__context-toggle"
            type="button"
            aria-label={label()}
            title={label()}
            aria-expanded={expanded() ? "true" : "false"}
            onClick={() => {
              if (expanded()) {
                collapseGap(gapProps.view, gapProps.line);
              } else {
                void expandGap(gapProps.view, gapProps.line, "all");
              }
            }}
          >
            <ContextText />
          </button>
        ) : (
          <span class="session-diff__gap-controls">
            <For
              each={
                [
                  ["up", "expandPreviousLines"],
                  ["all", "expandAllLines"],
                  ["down", "expandNextLines"],
                ] as const
              }
            >
              {([direction, labelKey]) => (
                <button
                  class={{ "session-diff__gap-count": direction === "all" }}
                  type="button"
                  aria-label={t(`chat.sessionDiff.${labelKey}`, {
                    count: String(direction === "all" ? gap()!.count : chunkCount()),
                  })}
                  onClick={() => void expandGap(gapProps.view, gapProps.line, direction)}
                >
                  {direction === "all" ? (
                    gapProps.line.text
                  ) : (
                    <Icon name={direction === "up" ? "chevronUp" : "chevronDown"} />
                  )}
                </button>
              )}
            </For>
          </span>
        )}
      </Show>
    );
  }
  function File(fileProps: {
    view: FileView;
    result: SessionsDiffResult;
    scrollRoot?: () => Element | null;
    eagerSyntax?: boolean;
  }) {
    let fileElement!: HTMLElement;
    let fileToggle: HTMLButtonElement | undefined;
    const source = () => fileProps.view.source;
    const file = () => fileProps.view.file;
    const collapsed = () => isCollapsed(file().path);
    const [syntaxVisible, setSyntaxVisible] = createSignal<boolean>(
      (previous) =>
        previous === true ||
        fileProps.eagerSyntax === true ||
        typeof IntersectionObserver === "undefined",
    );
    createIntersectionObserver(
      () =>
        props.active !== false && !collapsed() && !syntaxVisible() && fileElement
          ? [fileElement]
          : [],
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setSyntaxVisible(true);
        }
      },
      () => {
        const root = fileProps.scrollRoot?.() ?? null;
        return {
          root: root && fileElement && root.contains(fileElement) ? root : null,
          rootMargin: "800px 0px",
        };
      },
    );
    const rows = createMemo<ReturnType<typeof pairSessionDiffLines>>(
      (previous) =>
        pairedRows().get(fileProps.view) ?? (desktop() && collapsed() ? previous : undefined) ?? [],
    );
    const presentation = createDiffPresentation({
      get wordDiffs() {
        return desktop() ? wordDiffs() : true;
      },
      get active() {
        return props.active !== false && !collapsed();
      },
      get syntaxActive() {
        return props.active !== false && !collapsed() && syntaxVisible();
      },
      onRequestSyntax: () => setSyntaxVisible(true),
      get lines() {
        const current = source();
        if (collapsed() && current.hasParsed === false) {
          return [];
        }
        sourceGapRevision(current);
        return current.parsed?.lines ?? [];
      },
      get file() {
        return fileProps.view.file;
      },
      get rows() {
        return rows();
      },
    });
    onSettled(() => {
      const path = file().path;
      registerFileElement(path, fileElement, () => fileToggle);
      return registerPresentation(path, presentation);
    });
    const path = () => splitPath(file().path);
    const intrinsicSize = () => {
      sourceGapRevision(source());
      return `auto ${Math.max(80, Math.min(12_000, (source().parsed?.lines.length ?? 2) * 19))}px`;
    };
    const statusLabel = () => FILE_STATUS_LABELS[file().status] ?? FILE_STATUS_LABELS.modified;
    const body = () => (
      <div class="session-diff__file-body" style={{ "contain-intrinsic-size": intrinsicSize() }}>
        <SessionDiffFileBody
          file={file()}
          parsed={source().parsed}
          unavailableReason={fileProps.result.unavailableReason}
          split={effectiveSplit(file())}
          presentation={presentation}
          renderSkip={(line) => <Gap view={fileProps.view} line={line} />}
        />
      </div>
    );
    return (
      <section
        class={[
          "session-diff__file",
          { "is-selected": desktop() && selectedPath() === file().path },
        ]}
        data-status={file().status}
        data-collapsed={collapsed() ? "true" : "false"}
        ref={(element) => {
          fileElement = element;
        }}
      >
        <presentation.SyntaxLifetime />
        <div
          class="session-diff__file-header"
          onClick={(event) => {
            if (desktop() && event.target instanceof Element && !event.target.closest("button")) {
              toggleFile(file().path);
              fileToggle?.focus({ preventScroll: true });
            }
          }}
        >
          <button
            ref={(element) => {
              fileToggle = element;
            }}
            class="session-diff__file-toggle"
            type="button"
            aria-expanded={collapsed() ? "false" : "true"}
            aria-label={
              desktop() || mobile() ? `${file().path} — ${t(statusLabel()[1])}` : undefined
            }
            title={
              desktop() || mobile()
                ? undefined
                : file().oldPath
                  ? `${file().oldPath} → ${file().path}`
                  : file().path
            }
            onClick={() => toggleFile(file().path)}
          >
            <span
              class={["session-diff__chevron", { "session-diff__chevron--open": !collapsed() }]}
              hidden={desktop()}
            >
              <Icon name="chevronRight" />
            </span>
            {desktop() && <AttachmentFileIcon filename={file().path} mode="preview-with-favicon" />}
            <span
              class={["session-diff__status", `session-diff__status--${file().status}`]}
              title={t(statusLabel()[1])}
              hidden={desktop()}
            >
              {statusLabel()[0]}
            </span>
            <span class="session-diff__path">
              {file().oldPath && (
                <span class="session-diff__old-path" title={file().oldPath}>
                  <span
                    ref={createTextOverflow(() => file().oldPath)}
                    class="session-diff__old-path-text"
                  >
                    {file().oldPath}
                  </span>
                  <span class="session-diff__rename-arrow">→</span>
                </span>
              )}
              {desktop() && path().directory && (
                <span
                  ref={createTextOverflow(() => path().directory)}
                  class="session-diff__directory"
                  title={path().directory}
                >
                  {path().directory}/
                </span>
              )}
              <span class="session-diff__filename" title={path().name}>
                <ReviewFilename name={path().name} />
              </span>
              {desktop() && (
                <span
                  class={["session-diff__chevron", { "session-diff__chevron--open": !collapsed() }]}
                >
                  <Icon name="chevronRight" />
                </span>
              )}
              {!desktop() && path().directory && (
                <span
                  ref={createTextOverflow(() => path().directory)}
                  class="session-diff__directory"
                  title={path().directory}
                >
                  {path().directory}
                </span>
              )}
              {mobile() && file().untracked === true && (
                <small class="session-diff__directory">{t("chat.sessionDiff.untracked")}</small>
              )}
            </span>
            {!mobile() && file().untracked === true && (
              <span class="session-diff__badge">{t("chat.sessionDiff.untracked")}</span>
            )}
            {fileProps.result.unavailableReason !== "workspace_stopped" && (
              <DiffStatChips
                stat={
                  desktop()
                    ? { added: file().additions, removed: file().deletions }
                    : mobile()
                      ? { added: file().additions, removed: file().deletions }
                      : diffStat(file())
                }
              />
            )}
          </button>
          {desktop() && props.openFile && (
            <button
              type="button"
              class="oc-icon-button oc-icon-button--28 session-diff__open-file"
              aria-label={t("chat.sessionDiff.openFile")}
              title={t("chat.sessionDiff.openFile")}
              onClick={() => {
                void props.openFile?.(file().path);
              }}
            >
              <SessionDiffOpenIcon />
            </button>
          )}
          <button
            class="oc-icon-button oc-icon-button--28 session-diff__file-menu"
            type="button"
            aria-label={t("chat.sessionDiff.fileActions", { path: file().path })}
            onClick={(event) => {
              const absolutePath = fileProps.result.root
                ? localEditorFilePath(
                    { root: fileProps.result.root, path: file().path },
                    props.execNode,
                  )
                : null;
              openAnchoredMenu(event, {
                kind: "file",
                path: file().path,
                ...(absolutePath ? { absolutePath } : {}),
                canOpenFile: Boolean(props.openFile),
                canReveal: Boolean(props.revealFile),
                desktop: desktop(),
                collapsed: collapsed(),
                mobile: mobile(),
                canReadMarkdown:
                  desktop() &&
                  Boolean(props.openFileView) &&
                  /\.(md|markdown)$/i.test(file().path) &&
                  file().status !== "deleted" &&
                  file().binary !== true,
                canViewSource:
                  desktop() &&
                  Boolean(props.openFileView) &&
                  file().status !== "deleted" &&
                  file().binary !== true,
                canEdit:
                  desktop() &&
                  Boolean(props.openFileView) &&
                  file().status !== "deleted" &&
                  file().binary !== true
                    ? props.canEditFile?.(file().path)
                    : false,
              });
            }}
          >
            <Icon name="moreHorizontal" />
          </button>
        </div>
        <Show when={desktop()} fallback={<Show when={!collapsed()}>{body()}</Show>}>
          <FileDisclosure
            variant="review"
            open={!collapsed()}
            active={props.active !== false}
            instant={motionInstant()}
          >
            {body()}
          </FileDisclosure>
        </Show>
      </section>
    );
  }
  return File;
}
