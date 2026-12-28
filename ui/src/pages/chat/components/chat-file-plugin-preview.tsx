import { createMemo, createSignal, onSettled, Show, type Element } from "solid-js";
import { isSvgImageMediaPath } from "../../../lib/media-file-extension.ts";
import { pathDisplayName } from "../../../lib/path-display.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { sharedPluginsProjection } from "../../../lib/reactive/shared-application-projections.ts";
import { PluginView } from "../../../plugins/control-ui-view.solid.tsx";
import { AttachmentPreviewSkeleton } from "./chat-attachment-card-solid.tsx";
import {
  DOCUMENT_PREVIEW_MAX_BYTES,
  DOCUMENT_PREVIEW_TIMEOUT_MS,
  readDocumentPreviewBytes,
} from "./chat-document-preview.ts";
import { isHtmlDocument } from "./chat-html-preview.ts";
import type {
  ChatDetailPanelContent,
  FilePreviewSource,
  FileSidebarContent,
} from "./chat-sidebar-content-types.ts";

export function createFilePreviewRenderer(content: () => ChatDetailPanelContent | null) {
  const plugins = useOptionalApplication()?.plugins;
  const runtime = plugins && sharedPluginsProjection(plugins);
  return createMemo(() => {
    const file = content();
    let name: string;
    if (file?.kind === "file" && file.sessionFileSource) {
      if (
        file.mimeType === "text/markdown" ||
        /\.(?:md|markdown|mkd)$/i.test(file.name) ||
        isHtmlDocument(file.mimeType ?? "", file.name) ||
        isSvgImageMediaPath(file.name, file.mimeType)
      ) {
        return;
      }
      name = file.name;
    } else if (
      file?.kind === "markdown" &&
      file.fileDownload &&
      file.file &&
      (file.file.sizeBytes ?? 0) <= DOCUMENT_PREVIEW_MAX_BYTES
    ) {
      name = file.fileDownload.name;
    } else {
      return;
    }
    const extension = name.match(/\.([a-z0-9_-]+)$/i)?.[1]?.toLowerCase();
    return (
      extension &&
      runtime
        ?.read()
        .registrations("filePreviewRenderers")
        .find((entry) => entry.value.extensions.includes(extension))?.key
    );
  });
}

export function FilePluginPreview(props: {
  renderer?: string;
  name: string;
  source?: FilePreviewSource | FileSidebarContent;
  active?: boolean;
  onFailure?: () => void;
  children?: Element;
}) {
  const source = createMemo(() =>
    props.active !== false && props.renderer ? props.source : undefined,
  );
  return (
    <Show when={source()} keyed fallback={props.children}>
      {(file) => {
        const [bytes, setBytes] = createSignal<Uint8Array>();
        const [failed, setFailed] = createSignal(false);
        const fail = () => {
          setFailed(true);
          props.onFailure?.();
        };
        onSettled(() => {
          if ("content" in file) {
            const encoded = new TextEncoder().encode(file.content);
            if (encoded.byteLength > DOCUMENT_PREVIEW_MAX_BYTES) {
              fail();
            } else {
              setBytes(encoded);
            }
            return;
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
        return (
          <Show when={!failed()} fallback={props.children}>
            <Show when={bytes()} fallback={<AttachmentPreviewSkeleton />}>
              {(value) => (
                <PluginView
                  kind="filePreviewRenderers"
                  contributionKey={props.renderer!}
                  props={{ name: pathDisplayName(props.name), bytes: value() }}
                  mountDefaultView={() => {
                    fail();
                    return () => {};
                  }}
                />
              )}
            </Show>
          </Show>
        );
      }}
    </Show>
  );
}
