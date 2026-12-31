import { lazy } from "solid-js";
import { ignoreOptionalImportFailure } from "../../../app/stale-chunk-reload.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import "../../../styles/chat/attachments.css";
import type { AttachmentFileIconOptions } from "./chat-attachment-file-icon.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

const FileIcon = lazy(
  () =>
    import("./chat-attachment-file-icon-solid.tsx").catch((error: unknown) => {
      ignoreOptionalImportFailure(error);
      throw error;
    }),
  { export: "AttachmentFileIcon" },
);

export function AttachmentFavicon(
  props: Pick<AttachmentFileIconOptions, "filename" | "mimeType" | "unavailable">,
) {
  const fallback = () => (
    <span
      class={[
        "chat-attachment-file-icon",
        { "chat-attachment-file-icon--unavailable": props.unavailable },
      ]}
      aria-hidden="true"
      style={{ width: "20px", height: "20px" }}
    >
      <Icon name="fileText" style={{ display: "block", width: "100%", height: "100%" }} />
    </span>
  );
  return (
    <ChatLazyBoundary fallback={fallback()} errorContent={fallback()} hideError>
      <FileIcon
        filename={props.filename}
        mimeType={props.mimeType}
        unavailable={props.unavailable}
        mode="preview-with-favicon"
      />
    </ChatLazyBoundary>
  );
}
