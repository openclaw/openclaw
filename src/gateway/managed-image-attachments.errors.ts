import {
  resolveManagedMediaKind,
  type ManagedMediaKind,
} from "./managed-image-attachments.media-kind.js";

export class ManagedMediaTooLargeError extends Error {
  override name = "ManagedImageAttachmentError";

  constructor(
    message: string,
    readonly kind: ManagedMediaKind | "media" | null,
  ) {
    super(message);
  }
}

export function createManagedImageAttachmentError(message: string) {
  const error = new Error(message);
  error.name = "ManagedImageAttachmentError";
  return error;
}

export function getSanitizedManagedImageAttachmentError(
  error: unknown,
  label: string,
  kind: ManagedMediaKind | "media",
): Error {
  if (
    error instanceof Error &&
    (error.name === "ManagedImageAttachmentError" ||
      error.message.startsWith("Managed image attachment ") ||
      error.message.startsWith("Invalid image data URL"))
  ) {
    return error;
  }
  if (
    error instanceof Error &&
    error.name === "MediaFetchError" &&
    "code" in error &&
    error.code === "max_bytes"
  ) {
    return new ManagedMediaTooLargeError(
      `Managed ${kind} attachment ${JSON.stringify(label)} is too large to download`,
      "contentType" in error && typeof error.contentType === "string"
        ? resolveManagedMediaKind(error.contentType)
        : kind,
    );
  }
  return createManagedImageAttachmentError(
    `Managed ${kind} attachment ${JSON.stringify(label)} could not be prepared`,
  );
}
