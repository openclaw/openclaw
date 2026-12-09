import { isHeaderlessCsvMime } from "@openclaw/media-core/mime";
import type { JSX as SolidJSX } from "@solidjs/web";
import {
  createMemo,
  createSignal,
  Errored,
  For,
  isPending,
  latest,
  Loading,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import { MarkdownBlocks } from "../../../components/markdown-blocks-owner.ts";
import { createMarkdownRef } from "../../../components/markdown-dom-ref.ts";
import {
  markdownFileLinkFromEvent,
  markdownFileLinkFromKeyboardEvent,
  type MarkdownFileLinkTarget,
} from "../../../components/markdown-file-links.ts";
import { toSanitizedMarkdownHtml } from "../../../components/markdown.ts";
import { CopyButton } from "../../../components/solid/copy-button.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { createTextOverflow } from "../../../components/solid/text-overflow.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { registerChatSessionOptionalEnglish } from "../../../i18n/locales/en-chat-session-optional.ts";
import { registerFilePreviewEnglish } from "../../../i18n/locales/en-file-preview.ts";
import { formatBytes } from "../../../lib/agents/display.ts";
import type { EmbedSandboxMode } from "../../../lib/chat/canvas-embed-policy.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { createPendingFocus } from "../../../lib/reactive/pending-focus.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../../lib/solid-bridge.ts";
import { detectTextDirection } from "../../../lib/text-direction.ts";
import { AttachmentPreviewSkeleton } from "./chat-attachment-card-solid.tsx";
import { readAttachmentText } from "./chat-attachment-text-reader.ts";
import { HtmlPreview } from "./chat-html-preview-view.tsx";
import { isHtmlDocument } from "./chat-html-preview.ts";

registerEnglishCatalog(registerChatComposerEnglish);

registerEnglishCatalog(registerChatMediaEnglish);

registerEnglishCatalog(registerChatSessionOptionalEnglish);

registerEnglishCatalog(registerFilePreviewEnglish);

function MarkdownAttachment(props: { text: string; label: string; onBrowseFiles?: () => void }) {
  let article!: HTMLElement;
  let browseAction: HTMLButtonElement | undefined;
  let linkAction: HTMLElement | null = null;
  const [linkedFile, setLinkedFile] = createSignal<string | null>(null);
  const selectLinkedFile = (event: Event, target: MarkdownFileLinkTarget | null) => {
    if (!target?.documentRelative || !props.onBrowseFiles) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    linkAction =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("a[data-file-path]")
        : null;
    setLinkedFile(target.path);
    onSettled(() => browseAction?.focus());
  };
  const markdown = createMarkdownRef(() => ({
    incremental: true,
    content: toSanitizedMarkdownHtml(props.text, {
      mode: "document",
      remoteImages: false,
      codeBlockInteraction: "interactive",
      // Detached attachments have no source folder. Decorate authored links only;
      // the selected catalog row, never this reference, owns the eventual file read.
      documentFileLinks: props.onBrowseFiles ? "select" : false,
    }),
  }));
  onSettled(() => {
    const blocks = new MarkdownBlocks(article);
    blocks.update(true);
    return () => blocks.dispose();
  });
  return (
    <>
      <Show when={linkedFile()}>
        {(path) => (
          <div class="callout" role="status">
            <p>{t("chat.attachments.chooseLinkedFile", { path: path() })}</p>
            <button
              class="btn btn--sm"
              type="button"
              onClick={() => {
                setLinkedFile(null);
                linkAction?.focus();
              }}
            >
              {t("common.cancel")}
            </button>{" "}
            <button
              ref={(element) => {
                browseAction = element;
              }}
              class="btn btn--sm"
              type="button"
              onClick={() => {
                setLinkedFile(null);
                props.onBrowseFiles?.();
              }}
            >
              {t("chat.workspaceFiles.browseFiles")}
            </button>
          </div>
        )}
      </Show>
      <article
        ref={(element) => {
          article = element;
          markdown(element);
        }}
        class="sidebar-attachment-preview__markdown sidebar-markdown-reader sidebar-markdown"
        dir={detectTextDirection(props.text)}
        aria-label={props.label}
        onClick={(event) => selectLinkedFile(event, markdownFileLinkFromEvent(event))}
        onKeyDown={(event) => selectLinkedFile(event, markdownFileLinkFromKeyboardEvent(event))}
      />
    </>
  );
}

const CSV_PREVIEW_MAX_CELLS = 10_000;

// RFC 4180: quoted fields may hold commas, doubled quotes and line breaks.
function parseCsvRows(text: string): string[][] | null {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closedQuote = false;
  let recordStart = 0;
  let cellCount = 0;
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char !== '"') {
        field += char;
      } else if (source[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = false;
        closedQuote = true;
      }
    } else if (char === '"') {
      if (field || closedQuote) {
        return null;
      }
      quoted = true;
    } else if (char === "," || char === "\n" || char === "\r") {
      cellCount += 1;
      if (cellCount > CSV_PREVIEW_MAX_CELLS) {
        return null;
      }
      row.push(field);
      field = "";
      closedQuote = false;
      if (char === ",") {
        continue;
      }
      if (char === "\r" && source[index + 1] === "\n") {
        index += 1;
      }
      rows.push(row);
      row = [];
      recordStart = index + 1;
    } else {
      if (closedQuote) {
        return null;
      }
      field += char;
    }
  }
  if (quoted) {
    return null;
  }
  if (recordStart < source.length) {
    if (cellCount === CSV_PREVIEW_MAX_CELLS) {
      return null;
    }
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function CsvAttachment(props: {
  text: string;
  label: string;
  rows: string[][];
  hasHeader: boolean;
}) {
  return (
    <article
      class="sidebar-attachment-preview__markdown sidebar-attachment-preview__csv sidebar-markdown"
      dir={detectTextDirection(props.text)}
      aria-label={props.label}
    >
      <table tabindex={0}>
        <Show when={props.hasHeader ? props.rows[0] : undefined}>
          {(header) => (
            <thead>
              <tr>
                <For each={header()}>{(cell) => <th scope="col">{cell}</th>}</For>
              </tr>
            </thead>
          )}
        </Show>
        <tbody>
          <For each={props.hasHeader ? props.rows.slice(1) : props.rows}>
            {(row) => (
              <tr>
                <For each={row}>{(cell) => <td>{cell}</td>}</For>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </article>
  );
}

type TextAttachmentProps = {
  mobile: boolean;
  plainText: boolean;
  actions: SolidJSX.Element;
  embedSandboxMode: EmbedSandboxMode;
  src: string;
  sourceIdentity: string;
  label: string;
  mimeType: string;
  sizeBytes: number | undefined;
  onBrowseFiles: (() => void) | undefined;
};

type TextRead = (
  | { status: "empty" }
  | { status: "ready"; text: string }
  | { status: "failed"; error: unknown }
) & { attempt: number };

function TextAttachment(props: TextAttachmentProps, host: SolidBridgeElement<TextAttachmentProps>) {
  host.style.display = "contents";
  // A different attachment starts in preview mode; renewed tickets keep the chosen view.
  const identity = createMemo(() => props.sourceIdentity);
  const [source, setSource] = createSignal(() => {
    identity();
    return false;
  });
  const previewKind = createMemo(() => {
    if (props.plainText) {
      return null;
    }
    if (isHtmlDocument(props.mimeType, props.label)) {
      return "html";
    }
    const mimeType = props.mimeType.split(";", 1)[0]?.trim().toLowerCase();
    if (mimeType === "text/csv") {
      return "csv";
    }
    if (mimeType === "text/markdown" || mimeType === "text/x-markdown") {
      return "markdown";
    }
    if (/\.csv$/i.test(props.label)) {
      return "csv";
    }
    return /\.(?:md|markdown)$/i.test(props.label) ? "markdown" : null;
  });
  const htmlDocument = () => previewKind() === "html";
  // Ticket renewal retains a reader; changed identity or validation retires its observers.
  const readScope = createMemo(
    () => ({
      src: props.src,
      identity: props.sourceIdentity,
      size: props.sizeBytes,
      plain: props.plainText,
      mime: props.mimeType,
      label: props.label,
      html: htmlDocument(),
    }),
    {
      equals: (before, after) =>
        before.identity === after.identity &&
        before.size === after.size &&
        before.plain === after.plain &&
        before.mime === after.mime &&
        before.label === after.label &&
        (after.identity ? Boolean(before.src) === Boolean(after.src) : before.src === after.src),
    },
  );
  // Keep one pending presentation through metadata resolution and the first body read.
  const skeleton = <AttachmentPreviewSkeleton />;
  const readSource = (scope: ReturnType<typeof readScope>) => {
    const [retry, setRetry] = createSignal(0);
    const [retrying, setRetrying] = createSignal(false);
    let retryTrigger: { button: HTMLButtonElement; attempt: number } | undefined;
    let textElement: HTMLPreElement | undefined;
    const result = createMemo<TextRead>(async (previous) => {
      const attempt = retry();
      const current = { ...scope, src: props.src };
      if (!current.src) {
        return { status: "empty", attempt };
      }
      const controller = new AbortController();
      let active = true;
      onCleanup(() => {
        active = false;
        controller.abort();
      });
      const isCurrent = () =>
        active &&
        host.src === current.src &&
        host.sourceIdentity === current.identity &&
        host.sizeBytes === current.size &&
        host.plainText === current.plain &&
        host.mimeType === current.mime &&
        host.label === current.label;
      if (!isCurrent()) {
        return previous ?? { status: "empty", attempt };
      }
      let value: TextRead;
      try {
        const text = await readAttachmentText(
          current.src,
          current.size,
          controller.signal,
          current.html ? "html" : "full",
        );
        value = { status: "ready", text, attempt };
      } catch (error) {
        // Commit failure too: a renewed URL must not resurrect previously discarded text.
        value = { status: "failed", error, attempt };
      }
      // The bridge prepares content before connection; only adoption requires a connected host.
      return host.isConnected && isCurrent() ? value : (previous ?? { status: "empty", attempt });
    });
    createPendingFocus(result, {
      requested: (outcome) => outcome.attempt === retryTrigger?.attempt,
      focus: (outcome) => {
        const trigger = retryTrigger;
        onSettled(() => {
          if (!trigger || retryTrigger !== trigger) {
            return;
          }
          if (outcome.status === "ready" && host.ownerDocument.activeElement === trigger.button) {
            textElement?.focus({ preventScroll: true });
          }
          trigger.button.ariaDisabled = null;
          trigger.button.ariaBusy = null;
          retryTrigger = undefined;
          setRetrying(false);
        });
      },
    });
    const reader = createMemo(
      () => {
        const value = result();
        return value.status === "ready" ? { text: value.text } : undefined;
      },
      { equals: (before, after) => before?.text === after?.text },
    );
    const csvRows = createMemo(() => {
      const content = reader();
      return content && previewKind() === "csv" ? parseCsvRows(content.text) : null;
    });
    const hasPreview = () =>
      previewKind() === "csv" ? csvRows() !== null : previewKind() !== null;
    const pending = () => isPending(result) || result().status === "empty";
    const readFailure = () => {
      const value = result();
      if (value.status === "failed") {
        throw value.error;
      }
      return null;
    };
    return (
      <>
        <div class="sidebar-file-toolbar">
          <span
            ref={createTextOverflow(() => props.mimeType)}
            class="sidebar-file-toolbar__type"
            title={props.mimeType}
          >
            {props.mimeType || props.label.split(".").at(-1)}
          </span>
          {props.sizeBytes !== undefined && <span>{formatBytes(props.sizeBytes)}</span>}
          <span class="sidebar-file-toolbar__actions">
            <Loading>
              <Show when={reader()}>
                {(content) => <CopyButton text={content().text} idleLabel={t("common.copy")} />}
              </Show>
            </Loading>
            <span class="lit-content" style={{ display: "contents" }}>
              {props.actions}
            </span>
            <Loading>
              <Show when={retrying() || latest(result)?.status === "failed"}>
                <button
                  class="btn btn--sm"
                  type="button"
                  onClick={(event) => {
                    if (retryTrigger) {
                      return;
                    }
                    const attempt = retry() + 1;
                    retryTrigger = { button: event.currentTarget, attempt };
                    event.currentTarget.ariaDisabled = "true";
                    event.currentTarget.ariaBusy = "true";
                    setRetrying(true);
                    setRetry(attempt);
                  }}
                >
                  {t("common.retry")}
                </button>
              </Show>
              <Show when={reader() && hasPreview()}>
                <button
                  class="btn btn--sm"
                  type="button"
                  aria-pressed={source() ? "true" : "false"}
                  onClick={() => setSource((value) => !value)}
                >
                  {source()
                    ? t("chat.workspaceFiles.preview")
                    : htmlDocument()
                      ? t("chat.detailPanel.viewSource")
                      : t("chat.detailPanel.viewRawText")}
                </button>
              </Show>
            </Loading>
            <Show when={!props.mobile}>
              <a
                class="oc-icon-button oc-icon-button--28 rail-header__action"
                href={props.src || undefined}
                download={props.label}
                target="_blank"
                rel="noreferrer"
                aria-label={t("chat.mediaPlayer.download", { filename: props.label })}
              >
                <Icon name="download" />
              </a>
            </Show>
          </span>
        </div>
        <Loading fallback={skeleton}>
          {/* Errored retains children; retire the reader separately so its observers stop. */}
          <Show when={reader()} keyed>
            {(content) => (
              <>
                <Show when={htmlDocument()}>
                  <div class="chat-html-preview" hidden={source()}>
                    <HtmlPreview
                      content={content.text}
                      sourceIdentity={props.sourceIdentity || props.src}
                      title={props.label}
                      embedSandboxMode={props.embedSandboxMode}
                    />
                  </div>
                </Show>
                <Show
                  when={!source() && csvRows()}
                  fallback={
                    previewKind() === "markdown" && !source() ? (
                      <MarkdownAttachment
                        text={content.text}
                        label={props.label}
                        onBrowseFiles={props.onBrowseFiles}
                      />
                    ) : (
                      <pre
                        ref={elementRef((element: HTMLPreElement) => {
                          textElement = element;
                          return () => {
                            textElement = undefined;
                          };
                        })}
                        class="sidebar-attachment-preview__text"
                        tabindex={0}
                        aria-label={props.label}
                        hidden={htmlDocument() && !source()}
                      >
                        {content.text}
                      </pre>
                    )
                  }
                >
                  {(rows) => (
                    <CsvAttachment
                      text={content.text}
                      label={props.label}
                      rows={rows()}
                      hasHeader={!isHeaderlessCsvMime(props.mimeType)}
                    />
                  )}
                </Show>
              </>
            )}
          </Show>
          <Show
            when={!latest(reader) && pending()}
            fallback={
              <Errored
                fallback={() => (
                  <p class="muted" role="status">
                    {t(
                      htmlDocument()
                        ? "chat.attachments.htmlPreviewUnavailable"
                        : "chat.attachments.textPreviewUnavailable",
                    )}
                  </p>
                )}
              >
                {readFailure()}
              </Errored>
            }
          >
            {skeleton}
          </Show>
        </Loading>
      </>
    );
  };
  return (
    <Show when={readScope()} keyed>
      {readSource}
    </Show>
  );
}

export const ChatTextAttachment = defineSolidBridge<TextAttachmentProps>(
  "openclaw-chat-text-attachment",
  TextAttachment,
  {
    properties: {
      mobile: { default: false },
      plainText: { default: false },
      actions: { default: undefined, attribute: false },
      embedSandboxMode: { default: "scripts" },
      src: { default: "" },
      sourceIdentity: { default: "" },
      label: { default: "" },
      mimeType: { default: "" },
      sizeBytes: { default: undefined, type: Number },
      onBrowseFiles: { default: undefined, attribute: false },
    },
  },
);
declare global {
  interface HTMLElementTagNameMap {
    "openclaw-chat-text-attachment": SolidBridgeElement<TextAttachmentProps>;
  }
}
