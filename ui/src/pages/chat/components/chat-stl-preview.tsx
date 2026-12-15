import { createMemo, Errored, lazy, Loading, Show } from "solid-js";
import { t } from "../../../lib/reactive/i18n.ts";
import { AttachmentPreviewSkeleton } from "./chat-attachment-card-solid.tsx";
import type { FilePreviewSource } from "./chat-sidebar-content-types.ts";

const StlViewer = lazy(() => import("./chat-stl-viewer.tsx"));

export type StlSource =
  | { text: string }
  | { src: string; file?: FilePreviewSource; sizeBytes?: number; identity: string };

export function StlPreview(props: { source: StlSource; title: string }) {
  const source = createMemo(() => props.source, {
    equals: (a, b) =>
      "text" in a
        ? "text" in b && a.text === b.text
        : "src" in b &&
          a.identity === b.identity &&
          a.src === b.src &&
          a.file?.download === b.file?.download &&
          a.sizeBytes === b.sizeBytes,
  });
  return (
    <Show when={source()} keyed>
      {(value) => (
        <Errored
          fallback={() => (
            <div role="alert" class="sidebar-attachment-preview__unavailable">
              {t("chat.attachments.previewUnavailable")}
            </div>
          )}
        >
          <Loading fallback={<AttachmentPreviewSkeleton />}>
            <StlViewer source={value} title={props.title} />
          </Loading>
        </Errored>
      )}
    </Show>
  );
}
