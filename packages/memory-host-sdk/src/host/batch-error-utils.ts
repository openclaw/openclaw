import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import type { EmbeddingBatchOutputLine } from "./batch-output.js";
import { getBatchResponseError } from "./batch-response-error.js";
import { formatErrorMessage } from "./error-utils.js";

const BATCH_ERROR_DETAIL_MAX_CHARS = 500;
const BATCH_ERROR_DETAIL_TRUNCATED_SUFFIX = "... [truncated]";
const EMBEDDING_BATCH_UNAVAILABLE_CODE = "embedding_batch_unavailable";

export class EmbeddingBatchUnavailableError extends Error {
  readonly code = EMBEDDING_BATCH_UNAVAILABLE_CODE;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EmbeddingBatchUnavailableError";
  }
}

export function isEmbeddingBatchUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  try {
    return (error as { code?: unknown }).code === EMBEDDING_BATCH_UNAVAILABLE_CODE; // SAFETY: non-null object checked above
  } catch {
    return false;
  }
}

export function extractBatchErrorMessage(lines: EmbeddingBatchOutputLine[]): string | undefined {
  const first = lines.find((line) => line.error?.message || getBatchResponseError(line.response));
  return first?.error?.message || getBatchResponseError(first?.response);
}

export function formatBatchErrorDetail(detail: string | undefined): string | undefined {
  if (!detail) {
    return undefined;
  }
  return truncateWithMarker(formatErrorMessage(detail), BATCH_ERROR_DETAIL_MAX_CHARS, {
    marker: BATCH_ERROR_DETAIL_TRUNCATED_SUFFIX,
    reserve: BATCH_ERROR_DETAIL_TRUNCATED_SUFFIX.length,
    trimEnd: false,
  });
}

export function formatUnavailableBatchError(err: unknown): string | undefined {
  const message = formatBatchErrorDetail(formatErrorMessage(err));
  return message ? `error file unavailable: ${message}` : undefined;
}

/** Read and parse a provider batch error JSONL file into a bounded diagnostic detail. */
export async function readEmbeddingBatchErrorFile(params: {
  readContent: () => Promise<string>;
  malformedMessage?: string;
}): Promise<string | undefined> {
  try {
    const text = await params.readContent();
    const rawLines = text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (rawLines.length === 0) {
      return undefined;
    }
    const lines = rawLines.map((line) => {
      try {
        return JSON.parse(line) as EmbeddingBatchOutputLine; // SAFETY: callers validate parsed batch output fields
      } catch (err) {
        throw params.malformedMessage ? new Error(params.malformedMessage) : err;
      }
    });
    return formatBatchErrorDetail(extractBatchErrorMessage(lines));
  } catch (err) {
    return formatUnavailableBatchError(err);
  }
}
