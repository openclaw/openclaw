import type { JSX } from "@solidjs/web";
import { createMemo, Loading, onCleanup, Show } from "solid-js";
import type { ControlUiFilePreviewRenderer } from "../../../../../src/plugin-sdk/control-ui.js";
import { bytesToBase64 } from "../../../lib/bytes-base64.ts";
import { HtmlPreview, HtmlPreviewLoading } from "./chat-html-preview-view.tsx";
import { readResponseBytesWithinLimit } from "./chat-response-bytes.ts";
import type { FilePreviewSource } from "./chat-sidebar-content-types.ts";

export const PLUGIN_FILE_RENDERER_MAX_BYTES = 8 * 1024 * 1024;

export function buildPluginFileRendererDocument(
  script: string,
  file: { filename: string; mimeType?: string },
  bytes: ArrayBuffer,
): string {
  const encoder = new TextEncoder();
  const encodedMetadata = bytesToBase64(encoder.encode(JSON.stringify(file)));
  const encodedScript = bytesToBase64(encoder.encode(script));
  const encodedFile = bytesToBase64(new Uint8Array(bytes));
  // Keep the file payload and packaged renderer out of the document markup.
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; worker-src blob:; base-uri 'none'; form-action 'none'">
<style>html { color-scheme: light dark; } body { font: 14px system-ui; margin: 12px; }</style></head><body><main id="file-preview"></main><script>
(() => {
const decode = (value) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
const text = (value) => new TextDecoder().decode(decode(value));
const metadata = JSON.parse(text("${encodedMetadata}"));
globalThis.openclawFilePreview = Object.freeze({ ...metadata, bytes: decode("${encodedFile}") });
const script = document.createElement("script");
script.textContent = text("${encodedScript}");
document.body.append(script);
})();
</script></body></html>`;
}

export function PluginFileRenderer(props: {
  renderer: ControlUiFilePreviewRenderer;
  signal: AbortSignal;
  file: FilePreviewSource;
  title: string;
  fallback: () => JSX.Element;
}) {
  const document = createMemo(
    async () => {
      const { file, title, renderer, signal: ownerSignal } = props;
      const metadata = file.pluginRenderer;
      if (!metadata || metadata.size > PLUGIN_FILE_RENDERER_MAX_BYTES) {
        return undefined;
      }
      const lifecycle = new AbortController();
      onCleanup(() => lifecycle.abort());
      const signal = AbortSignal.any([ownerSignal, lifecycle.signal, AbortSignal.timeout(10_000)]);
      try {
        const source = await file.download(signal);
        if (!source || !("url" in source) || signal.aborted) {
          return undefined;
        }
        const response = await fetch(source.url, {
          credentials: "same-origin",
          redirect: "error",
          signal,
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return undefined;
        }
        const bytes = await readResponseBytesWithinLimit(response, PLUGIN_FILE_RENDERER_MAX_BYTES);
        return !signal.aborted && bytes && bytes.byteLength === metadata.size
          ? buildPluginFileRendererDocument(
              renderer.script,
              { filename: title, mimeType: metadata.mimeType },
              bytes,
            )
          : undefined;
      } catch {
        return undefined;
      }
    },
    { loadingValue: undefined },
  );
  return (
    <Loading fallback={<HtmlPreviewLoading />}>
      <Show when={document()} fallback={props.fallback()}>
        {(content) => (
          <HtmlPreview
            desktop
            content={content()}
            clientDocument
            sourceIdentity={props.file.pluginRenderer?.identity ?? ""}
            title={props.title}
            embedSandboxMode="scripts"
          />
        )}
      </Show>
    </Loading>
  );
}
