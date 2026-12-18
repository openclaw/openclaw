import { DocReviewError } from "./errors.js";
import { asRecord } from "./json.js";

/** Automatic pre-review: one model pass over each new document that leaves pending suggestions. */
export type PreAnnotationConfig = {
  enabled: boolean;
  /** Provider/model ref; empty uses the configured agent model. Never falls back to another model. */
  model?: string;
  /** Requested reasoning effort, normalized by the host for the model. */
  thinking: string;
  /** Documents with more characters of text are not sent; the review names the limit. */
  maxChars: number;
  maxSuggestions: number;
  timeoutSeconds: number;
  /** Also pre-review a new revision (re-ingest or Einarbeiten). Off by default. */
  onRevision: boolean;
};

export type DocReviewConfig = {
  dataDir?: string;
  fileRoots: string[];
  defaultAuthor: string;
  preAnnotationRequired: boolean;
  preAnnotation: PreAnnotationConfig;
};

export const DEFAULT_AUTHOR = "operator";

export const DEFAULT_PRE_ANNOTATION: PreAnnotationConfig = {
  enabled: true,
  thinking: "max",
  maxChars: 200_000,
  maxSuggestions: 40,
  timeoutSeconds: 1200,
  onRevision: false,
};

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DocReviewError("invalid-input", `${field} must be a non-empty string`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new DocReviewError("invalid-input", `${field} must be true or false`);
  }
  return value;
}

function optionalPositiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new DocReviewError("invalid-input", `${field} must be a whole number from 1`);
  }
  return value;
}

export function parsePreAnnotationConfig(raw: unknown): PreAnnotationConfig {
  if (raw === undefined || raw === null) {
    return { ...DEFAULT_PRE_ANNOTATION };
  }
  const record = asRecord(raw);
  if (!record) {
    throw new DocReviewError("invalid-input", "preAnnotation must be an object");
  }
  // A cleared model field ("") means: use the target agent's configured model.
  const rawModel = record.model;
  if (rawModel !== undefined && rawModel !== null && typeof rawModel !== "string") {
    throw new DocReviewError("invalid-input", "preAnnotation.model must be a provider/model ref");
  }
  const model =
    typeof rawModel === "string" && rawModel.trim().length > 0 ? rawModel.trim() : undefined;
  if (model !== undefined && !/^[^\s/]+\/\S+$/u.test(model)) {
    throw new DocReviewError("invalid-input", "preAnnotation.model must be a provider/model ref");
  }
  const thinking = optionalString(record.thinking, "preAnnotation.thinking")?.trim();
  if (thinking !== undefined && !THINKING_LEVELS.has(thinking)) {
    throw new DocReviewError(
      "invalid-input",
      `preAnnotation.thinking must be one of ${[...THINKING_LEVELS].join(", ")}`,
    );
  }
  const defaults = DEFAULT_PRE_ANNOTATION;
  return {
    enabled: optionalBoolean(record.enabled, "preAnnotation.enabled") ?? defaults.enabled,
    ...(model === undefined ? {} : { model }),
    thinking: thinking ?? defaults.thinking,
    maxChars:
      optionalPositiveInteger(record.maxChars, "preAnnotation.maxChars") ?? defaults.maxChars,
    maxSuggestions:
      optionalPositiveInteger(record.maxSuggestions, "preAnnotation.maxSuggestions") ??
      defaults.maxSuggestions,
    timeoutSeconds:
      optionalPositiveInteger(record.timeoutSeconds, "preAnnotation.timeoutSeconds") ??
      defaults.timeoutSeconds,
    onRevision:
      optionalBoolean(record.onRevision, "preAnnotation.onRevision") ?? defaults.onRevision,
  };
}

/** Reads `plugins.entries.docreview.config` without trusting its shape. */
/**
 * One schema for both the entry and the manifest properties: the runtime parse and
 * the documented config describe the same keys, so the entry schema cannot drift.
 */
export const docReviewConfigSchema = { parse: parseDocReviewConfig };

export function parseDocReviewConfig(raw: unknown): DocReviewConfig {
  if (raw === undefined || raw === null) {
    return {
      fileRoots: [],
      defaultAuthor: DEFAULT_AUTHOR,
      preAnnotationRequired: true,
      preAnnotation: { ...DEFAULT_PRE_ANNOTATION },
    };
  }
  const record = asRecord(raw);
  if (!record) {
    throw new DocReviewError("invalid-input", "the OpenReview configuration must be an object");
  }
  const fileRoots: string[] = [];
  const roots = record.fileRoots;
  if (roots !== undefined && roots !== null) {
    if (!Array.isArray(roots)) {
      throw new DocReviewError("invalid-input", "fileRoots must be a list of absolute paths");
    }
    for (const root of roots) {
      if (typeof root !== "string" || root.trim().length === 0) {
        throw new DocReviewError("invalid-input", "fileRoots must be a list of absolute paths");
      }
      fileRoots.push(root);
    }
  }
  const preAnnotationRequired = record.preAnnotationRequired;
  return {
    dataDir: optionalString(record.dataDir, "dataDir"),
    fileRoots,
    defaultAuthor: optionalString(record.defaultAuthor, "defaultAuthor") ?? DEFAULT_AUTHOR,
    preAnnotationRequired:
      preAnnotationRequired === undefined ? true : preAnnotationRequired === true,
    preAnnotation: parsePreAnnotationConfig(record.preAnnotation),
  };
}
