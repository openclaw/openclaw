import { createMemo, createSignal, onSettled, Show, type Element } from "solid-js";
import { isSvgImageMediaPath } from "../../../lib/media-file-extension.ts";
import { pathDisplayName } from "../../../lib/path-display.ts";
import { PluginView } from "../../../plugins/control-ui-view.solid.tsx";
import { AttachmentCardHeader, AttachmentPreviewSkeleton } from "./chat-attachment-card-solid.tsx";
import {
  DOCUMENT_PREVIEW_MAX_BYTES,
  DOCUMENT_PREVIEW_TIMEOUT_MS,
  readDocumentPreviewBytes,
} from "./chat-document-preview.ts";
import { createFilePreviewRendererForName } from "./chat-file-preview-match.ts";
import type { FileViewControls } from "./chat-file-reader-controls.ts";
import { isHtmlDocument } from "./chat-html-preview.ts";
import type {
  ChatDetailPanelContent,
  FilePreviewSource,
  FileSidebarContent,
} from "./chat-sidebar-content-types.ts";

export function createFilePreviewRenderer(content: () => ChatDetailPanelContent | null) {
  return createFilePreviewRendererForName(() => {
    const file = content();
    if (file?.kind === "file" && file.sessionFileSource) {
      if (
        file.mimeType === "text/markdown" ||
        /\.(?:md|markdown|mkd)$/i.test(file.name) ||
        isHtmlDocument(file.mimeType ?? "", file.name) ||
        isSvgImageMediaPath(file.name, file.mimeType)
      ) {
        return undefined;
      }
      return file.name;
    }
    if (
      file?.kind === "markdown" &&
      file.fileDownload &&
      file.file &&
      (file.file.sizeBytes ?? 0) <= DOCUMENT_PREVIEW_MAX_BYTES
    ) {
      return file.fileDownload.name;
    }
    return undefined;
  });
}

export function FilePluginPreview(props: {
  renderer?: FileViewControls["filePreviewRenderer"];
  name: string;
  source?: FilePreviewSource | FileSidebarContent | string;
  active?: boolean;
  onFailure?: () => void;
  present?: (preview: Element) => Element;
  children?: Element;
}) {
  const source = createMemo(
    () =>
      props.active !== false && props.renderer && props.source
        ? { file: props.source, renderer: props.renderer }
        : undefined,
    {
      equals: (a, b) =>
        a?.file === b?.file &&
        a?.renderer.key === b?.renderer.key &&
        a?.renderer.signal === b?.renderer.signal,
    },
  );
  return (
    <Show when={source()} keyed fallback={props.children}>
      {({ file, renderer }) => {
        const [bytes, setBytes] = createSignal<Uint8Array>();
        const [failed, setFailed] = createSignal(false);
        const fail = () => {
          setFailed(true);
          props.onFailure?.();
        };
        onSettled(() => {
          if (typeof file !== "string" && "content" in file) {
            const encoded = new TextEncoder().encode(file.content);
            if (encoded.byteLength > DOCUMENT_PREVIEW_MAX_BYTES) {
              fail();
            } else {
              setBytes(encoded);
            }
            return undefined;
          }
          const controller = new AbortController();
          const signal = AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(DOCUMENT_PREVIEW_TIMEOUT_MS),
          ]);
          void readDocumentPreviewBytes(file, signal).then(
            (value) => {
              if (!signal.aborted) {
                setBytes(new Uint8Array(value));
              }
            },
            () => {
              if (!controller.signal.aborted) {
                fail();
              }
            },
          );
          return () => controller.abort();
        });
        const preview = () => (
          <Show when={bytes()} fallback={<AttachmentPreviewSkeleton />}>
            {(value) => (
              <PluginView
                kind="filePreviewRenderers"
                contributionKey={renderer.key}
                props={{ name: pathDisplayName(props.name), bytes: value() }}
                mountDefaultView={() => {
                  fail();
                  return () => {};
                }}
              />
            )}
          </Show>
        );
        return (
          <Show when={!failed()} fallback={props.children}>
            {props.present ? props.present(preview()) : preview()}
          </Show>
        );
      }}
    </Show>
  );
}

export function InlinePluginAttachmentPreview(props: {
  renderer: NonNullable<FileViewControls["filePreviewRenderer"]>;
  label: string;
  mimeType?: string;
  sizeBytes?: number;
  source?: string;
  downloadHref?: string;
  onExpand?: () => void;
  fallback: Element;
  onLoaded?: () => void;
}): Element {
  onSettled(() => {
    props.onLoaded?.();
  });
  return (
    <FilePluginPreview
      renderer={props.renderer}
      name={props.label}
      source={props.source}
      present={(preview) => (
        <div class="chat-assistant-attachment-card chat-assistant-attachment-card--document chat-assistant-attachment-card--plugin-preview">
          <AttachmentCardHeader
            kind="document"
            label={props.label}
            mimeType={props.mimeType}
            sizeBytes={props.sizeBytes}
            downloadHref={props.downloadHref}
            onExpand={props.onExpand}
            visualMode="preview-with-favicon"
          />
          <div class="chat-assistant-attachment-card__plugin-stage">{preview}</div>
        </div>
      )}
    >
      {props.fallback}
    </FilePluginPreview>
  );
}
