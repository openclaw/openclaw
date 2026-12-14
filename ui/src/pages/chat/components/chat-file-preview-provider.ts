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

type RendererRegistration<Input, Result> = {
  score: (input: Input) => number;
  result: Result;
};

/** Zero means ineligible; equal scores preserve registration order. */
function selectRenderer<Input, Result>(
  input: Input,
  registrations: Iterable<RendererRegistration<Input, Result>>,
): Result | undefined {
  let best = 0;
  let result: Result | undefined;
  for (const registration of registrations) {
    const score = registration.score(input);
    if (score > best) {
      best = score;
      result = registration.result;
    }
  }
  return result;
}

const pdfProvider = {
  id: "pdf",
  matches: (file: FilePreviewMetadata) => isPdfAttachment(file.mimeType, file.filename),
};
const textProvider = {
  id: "text",
  matches: (file: FilePreviewMetadata) => isTextAttachment(file.mimeType, file.filename),
};

/** Match compound extensions first, but reserve PDF for the host. */
export function selectRegisteredFileRenderer<
  T extends { value: { extensions: readonly string[] } },
>(file: FilePreviewMetadata, entries: readonly T[]): T | undefined {
  type Selection = { kind: "native" } | { kind: "sandbox"; entry: T };
  const native: RendererRegistration<FilePreviewMetadata, Selection> = {
    score: (input) => (/\.pdf$/i.test(input.filename) || pdfProvider.matches(input) ? Infinity : 0),
    result: { kind: "native" },
  };
  const selection = selectRenderer<FilePreviewMetadata, Selection>(file, [
    native,
    ...entries.map((entry): RendererRegistration<FilePreviewMetadata, Selection> => ({
      score: ({ filename }) => {
        const name = filename.toLowerCase();
        return entry.value.extensions.reduce(
          (best, extension) => (name.endsWith(extension) ? Math.max(best, extension.length) : best),
          0,
        );
      },
      result: { kind: "sandbox", entry },
    })),
  ]);
  return selection?.kind === "sandbox" ? selection.entry : undefined;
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

const nativeAttachmentRegistrations = attachmentViewers.map((viewer, index) => ({
  score: (input: AttachmentPreviewInput) =>
    viewer.matches(input) ? attachmentViewers.length - index : 0,
  result: viewer.id,
}));

export function selectAttachmentViewer(file: AttachmentPreviewInput) {
  return selectRenderer(file, nativeAttachmentRegistrations);
}
