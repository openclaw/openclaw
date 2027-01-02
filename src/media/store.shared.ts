import { formatByteSize } from "@openclaw/normalization-core";
import { ImageOptimizationLimitError } from "./image-optimization-error.js";

export const MEDIA_FILE_MODE = 0o644;

export function formatMediaSize(bytes: number): string {
  return formatByteSize(bytes, {
    style: "legacy-binary",
    maxUnit: "mega",
    separator: "",
    fractionDigits: (value) => (Number.isInteger(value) ? 0 : 2),
  });
}

export function formatExactMediaSize(bytes: number): string {
  const unit = bytes >= 1024 * 1024 ? 1024 * 1024 : bytes >= 1024 ? 1024 : 1;
  const text = formatMediaSize(bytes);
  return Number.isInteger((bytes / unit) * 100) ? text : `${text} (${bytes} bytes)`;
}

type SaveMediaSourceErrorCode =
  | "invalid-path"
  | "not-found"
  | "not-file"
  | "path-mismatch"
  | "too-large";

export function isMediaSizeLimitError(error: unknown): error is Error & { maxBytes: number } {
  return (
    (error instanceof ImageOptimizationLimitError ||
      (error instanceof SaveMediaSourceError && error.code === "too-large")) &&
    typeof error.maxBytes === "number" &&
    Number.isFinite(error.maxBytes) &&
    error.maxBytes > 0
  );
}

export class SaveMediaSourceError extends Error {
  code: SaveMediaSourceErrorCode;
  readonly maxBytes?: number;

  constructor(
    code: SaveMediaSourceErrorCode,
    message: string,
    options?: ErrorOptions & { maxBytes?: number },
  ) {
    super(message, options);
    this.code = code;
    this.maxBytes = options?.maxBytes;
    this.name = "SaveMediaSourceError";
  }

  static tooLarge(maxBytes: number, options?: ErrorOptions): SaveMediaSourceError {
    const limit = formatMediaSize(maxBytes);
    return new SaveMediaSourceError("too-large", `Media exceeds ${limit} limit`, {
      ...options,
      maxBytes,
    });
  }
}
