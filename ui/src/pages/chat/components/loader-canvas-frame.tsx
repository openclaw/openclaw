import { createMemo, createSignal, Errored, lazy, onSettled, Show } from "solid-js";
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
          const [attempt, setAttempt] = createSignal(0);
          const html = createMemo<string | undefined>(
            async () => {
              attempt();
              const response = await fetch(src, { credentials: "same-origin" });
              const type = response.headers.get("content-type") ?? "";
              if (!response.ok || !/^text\/html\b/iu.test(type)) {
                throw new Error(t("chat.attachments.previewUnavailable"));
              }
              return await response.text();
            },
            { loadingValue: undefined },
          );
          return (
            <Errored
              fallback={(error) => (
                <div class="chat-html-preview__error" role="alert">
                  {formatUiError(error())}
                  <button
                    class="btn btn--sm"
                    type="button"
                    onClick={() => setAttempt((value) => value + 1)}
                  >
                    {t("common.retry")}
                  </button>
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
                        assetBaseUrl={src}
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
