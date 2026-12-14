import { isTextAttachment } from "../../../lib/media-file-extension.ts";

export function isPdfAttachment(rawMimeType: string, filename: string): boolean {
  const mimeType = rawMimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (
    mimeType === "application/pdf" ||
    ((!mimeType || mimeType === "application/octet-stream") && /\.pdf$/i.test(filename))
  );
}

export type FilePreviewMetadata = {
  mimeType: string;
  filename: string;
};

export type FilePreviewProvider = {
  id: string;
  matches: (file: FilePreviewMetadata) => boolean;
};

const pdfProvider = {
  id: "pdf",
  matches: (file: FilePreviewMetadata) => isPdfAttachment(file.mimeType, file.filename),
};
const textProvider = {
  id: "text",
  matches: (file: FilePreviewMetadata) => isTextAttachment(file.mimeType, file.filename),
};

/** Dedicated viewers precede registered renderers; generic text is a fallback. */
export function selectFilePreviewProvider(
  file: FilePreviewMetadata,
  providers: readonly FilePreviewProvider[] = [],
): FilePreviewProvider | undefined {
  if (pdfProvider.matches(file)) {
    return pdfProvider;
  }
  return (
    providers.find((provider) => provider.matches(file)) ??
    (textProvider.matches(file) ? textProvider : undefined)
  );
}

/** Match compound extensions before shorter ones; equivalent matches retain registration order. */
export function selectRegisteredFileRenderer<
  T extends { value: { extensions: readonly string[] } },
>(file: FilePreviewMetadata, entries: readonly T[]): T | undefined {
  const filename = file.filename.toLowerCase();
  if (filename.endsWith(".pdf") || selectFilePreviewProvider(file)?.id === "pdf") {
    return undefined;
  }
  let winner: T | undefined;
  let longest = 0;
  for (const entry of entries) {
    for (const extension of entry.value.extensions) {
      if (extension.length > longest && filename.endsWith(extension)) {
        winner = entry;
        longest = extension.length;
      }
    }
  }
  return winner;
}

/** Host-owned players keep their existing source and authorization requirements. */
const attachmentViewers = [
  {
    id: "pdf",
    matches: (file: AttachmentPreviewInput) =>
      file.kind === "document" && file.local && file.hasDocumentSource && pdfProvider.matches(file),
  },
  {
    id: "text",
    matches: (file: AttachmentPreviewInput) =>
      file.local && file.hasMediaSource && textProvider.matches(file),
  },
  {
    id: "video",
    matches: (file: AttachmentPreviewInput) => file.kind === "video" && file.hasMediaSource,
  },
  { id: "passive", matches: (file: AttachmentPreviewInput) => file.hasPassivePreview },
  { id: "image-or-state", matches: (file: AttachmentPreviewInput) => file.showImageOrState },
  { id: "audio", matches: (file: AttachmentPreviewInput) => file.kind === "audio" },
] as const;

type AttachmentPreviewInput = FilePreviewMetadata & {
  kind: "audio" | "video" | "image" | "document";
  local: boolean;
  hasDocumentSource: boolean;
  hasMediaSource: boolean;
  hasPassivePreview: boolean;
  showImageOrState: boolean;
};

export function selectAttachmentViewer(file: AttachmentPreviewInput) {
  return attachmentViewers.find((viewer) => viewer.matches(file))?.id;
}
