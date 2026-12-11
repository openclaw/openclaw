import { createMemo, Errored, lazy, onSettled, Show } from "solid-js";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import type { EmbedSandboxMode } from "../../../lib/chat/canvas-embed-policy.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { HtmlPreviewLoading } from "./chat-html-preview-view.tsx";
import { ChatImportBoundary } from "./chat-import-boundary.tsx";

registerEnglishCatalog(registerChatComposerEnglish);

const Preview = lazy(() => import("./chat-html-preview-element.tsx"), {
  export: "ChatHtmlPreview",
});

export type LoaderCanvasExportSource = { readonly documentHtml: string };

export function LoaderCanvasFrame(props: {
  onExportSource?: (source: LoaderCanvasExportSource | undefined) => void;
  src: string;
  title: string;
  sandbox: string;
  height?: number;
}) {
  const documentInput = createMemo<{ src: string; mode: EmbedSandboxMode } | undefined>(
    () =>
      props.src
        ? {
            src: props.src,
            mode: props.sandbox.split(/\s+/u).includes("allow-scripts") ? "scripts" : "strict",
          }
        : undefined,
    { equals: (previous, next) => previous?.src === next?.src && previous?.mode === next?.mode },
  );
  return (
    <div
      class="chat-tool-card__loader-frame"
      style={{
        display: "flex",
        "flex-direction": "column",
        width: "100%",
        height: props.height ? `${props.height}px` : undefined,
        "min-height": `${props.height ?? 420}px`,
      }}
    >
      <Show when={documentInput()} keyed>
        {({ src, mode }) => {
          const html = createMemo<string | undefined>(
            async () => {
              const response = await fetch(src, { credentials: "same-origin" });
              const type = response.headers.get("content-type") ?? "";
              if (!response.ok || !/^text\/html\b/iu.test(type)) {
                throw new Error(t("chat.attachments.previewUnavailable"));
              }
              const [source, { prepareHtmlPreviewAssets }, { readGatewayDocumentAssets }] =
                await Promise.all([
                  response.text(),
                  import("./chat-html-preview-assets.ts"),
                  import("./chat-html-preview-gateway-assets.ts"),
                ]);
              const prepared = await prepareHtmlPreviewAssets(source, mode !== "strict", (refs) =>
                readGatewayDocumentAssets(src, refs),
              );
              return prepared.html;
            },
            { loadingValue: undefined },
          );
          return (
            <Errored
              fallback={(error) => (
                <div class="chat-html-preview__error" role="alert">
                  {formatUiError(error())}
                </div>
              )}
            >
              <Show when={html()} keyed fallback={<HtmlPreviewLoading />}>
                {(content) => {
                  onSettled(() => {
                    props.onExportSource?.({ documentHtml: content });
                    return () => props.onExportSource?.(undefined);
                  });
                  return (
                    <ChatImportBoundary
                      identity={[src, content]}
                      fallback={() => <HtmlPreviewLoading />}
                    >
                      <Preview
                        desktop={false}
                        html={content}
                        sourceIdentity={src}
                        title={props.title}
                        embedSandboxMode={mode}
                        style={{
                          display: "flex",
                          flex: "1 1 auto",
                          "flex-direction": "column",
                          "min-height": "0",
                        }}
                      />
                    </ChatImportBoundary>
                  );
                }}
              </Show>
            </Errored>
          );
        }}
      </Show>
    </div>
  );
}
