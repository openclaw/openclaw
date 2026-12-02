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

const builtInProviders = [
  { id: "pdf", matches: (file) => isPdfAttachment(file.mimeType, file.filename) },
  { id: "text", matches: (file) => isTextAttachment(file.mimeType, file.filename) },
] satisfies FilePreviewProvider[];

/** Built-in readers retain priority over extensions. No match leaves download available. */
export function selectFilePreviewProvider(
  file: FilePreviewMetadata,
  providers: readonly FilePreviewProvider[] = [],
): FilePreviewProvider | undefined {
  return (
    builtInProviders.find((provider) => provider.matches(file)) ??
    providers.find((provider) => provider.matches(file))
  );
}
