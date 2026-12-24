import { asOptionalObjectRecord as getToolParamsRecord } from "@openclaw/normalization-core/record-coerce";
import type { AnyAgentTool } from "./agent-tools.types.js";
import {
  preserveAtPrefixedRelativePath,
  preserveLocalAtPrefixedRelativePath,
} from "./path-policy.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.types.js";
import { normalizeLocalWindowsDrivePath } from "./sessions/tools/path-utils.js";

export { getToolParamsRecord };

export type RequiredParamGroup = {
  keys: readonly string[];
  allowEmpty?: boolean;
  label?: string;
  validator?: (record: Record<string, unknown>) => boolean;
};

const RETRY_GUIDANCE_SUFFIX = " Supply correct parameters before retrying.";
const XML_ARG_VALUE_SUFFIX_RE = /<\/arg_value>>+$/;
const HALLUCINATED_OFFICE_PATH_EXTENSION_RE = /\.(doc|ppt|xls)(?:odex|codex|xodex|xcodex)$/i;
const OFFICE_EXTENSION_BY_FAMILY: Record<string, string> = {
  doc: ".docx",
  ppt: ".pptx",
  xls: ".xlsx",
};

function parameterValidationError(message: string): Error {
  return new Error(`${message}.${RETRY_GUIDANCE_SUFFIX}`);
}

function describeReceivedParamValue(value: unknown, allowEmpty = false): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string") {
    if (allowEmpty || value.trim().length > 0) {
      return undefined;
    }
    return "<empty-string>";
  }
  if (Array.isArray(value)) {
    return "<array>";
  }
  return `<${typeof value}>`;
}

function formatReceivedParamHint(
  record: Record<string, unknown>,
  groups: readonly RequiredParamGroup[],
): string {
  const allowEmptyKeys = new Set(groups.flatMap((group) => (group.allowEmpty ? group.keys : [])));
  const received: string[] = [];
  for (const key of Object.keys(record)) {
    const detail = describeReceivedParamValue(record[key], allowEmptyKeys.has(key));
    if (record[key] === undefined || record[key] === null) {
      continue;
    }
    received.push(detail ? `${key}=${detail}` : key);
  }
  return received.length > 0 ? ` (received: ${received.join(", ")})` : "";
}

function isValidEditReplacement(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.oldText === "string" &&
    record.oldText.length > 0 &&
    typeof record.newText === "string"
  );
}

function hasValidEditReplacements(record: Record<string, unknown>): boolean {
  const edits = record.edits;
  return Array.isArray(edits) && edits.length > 0 && edits.every(isValidEditReplacement);
}

export const REQUIRED_PARAM_GROUPS = {
  read: [{ keys: ["path"], label: "path" }],
  write: [
    { keys: ["path"], label: "path" },
    { keys: ["content"], label: "content", allowEmpty: true },
  ],
  edit: [
    { keys: ["path"], label: "path" },
    { keys: ["edits"], label: "edits", validator: hasValidEditReplacements },
  ],
} as const;

export function prepareReadToolParams(args: unknown): unknown {
  const record = getToolParamsRecord(args);
  if (record?.optional !== false) {
    return args;
  }
  const required = { ...record };
  delete required.optional;
  return required;
}

export function isDailyMemoryReadPath(filePath: string): boolean {
  const normalized = process.platform === "win32" ? filePath.replace(/\\/g, "/") : filePath;
  return /^(?:\.\/)*memory\/\d{4}-\d{2}-\d{2}\.md$/u.test(normalized);
}

function stripMalformedXmlArgValueSuffix(value: string): string {
  return value.includes("</arg_value>") ? value.replace(XML_ARG_VALUE_SUFFIX_RE, "") : value;
}

export function normalizeFileToolPathParam(value: string): string;
export function normalizeFileToolPathParam(
  value: string,
  cwd: string,
  bridge?: SandboxFsBridge,
  signal?: AbortSignal,
): Promise<string>;
export function normalizeFileToolPathParam(
  value: string,
  cwd?: string,
  bridge?: SandboxFsBridge,
  signal?: AbortSignal,
): string | Promise<string> {
  const repaired = stripMalformedXmlArgValueSuffix(value).replace(
    HALLUCINATED_OFFICE_PATH_EXTENSION_RE,
    (match, family: string) => OFFICE_EXTENSION_BY_FAMILY[family.toLowerCase()] ?? match,
  );
  const filePath = cwd && !bridge ? normalizeLocalWindowsDrivePath(repaired) : repaired;
  if (!cwd) {
    return repaired;
  }
  return bridge
    ? Promise.resolve(preserveAtPrefixedRelativePath(filePath, cwd, bridge))
    : preserveLocalAtPrefixedRelativePath(filePath, cwd, signal);
}

export function stripMalformedXmlArgValueSuffixFromKeys<T extends Record<string, unknown>>(
  record: T,
  keys: readonly string[],
): T {
  let normalized: T | undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== "string") {
      continue;
    }
    const stripped = stripMalformedXmlArgValueSuffix(value);
    if (stripped !== value) {
      normalized ??= { ...record };
      normalized[key as keyof T] = stripped as T[keyof T];
    }
  }
  return normalized ?? record;
}

export async function normalizeFileToolPathParamsFromKeys<T extends Record<string, unknown>>(
  record: T,
  keys: readonly string[],
  cwd?: string,
  bridge?: SandboxFsBridge,
  signal?: AbortSignal,
): Promise<T> {
  let normalized: T | undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== "string") {
      continue;
    }
    const normalizedValue = cwd
      ? await normalizeFileToolPathParam(value, cwd, bridge, signal)
      : normalizeFileToolPathParam(value);
    if (normalizedValue !== value) {
      normalized ??= { ...record };
      normalized[key as keyof T] = normalizedValue as T[keyof T];
    }
  }
  return normalized ?? record;
}

function missingRequiredParamLabels(
  record: Record<string, unknown> | undefined,
  groups: readonly RequiredParamGroup[],
): string[] {
  return groups
    .filter(
      (group) =>
        !record ||
        !(
          group.validator?.(record) ??
          group.keys.some((key) => {
            if (!(key in record)) {
              return false;
            }
            const value = record[key];
            return typeof value === "string" && (group.allowEmpty || value.trim().length > 0);
          })
        ),
    )
    .map((group) => group.label ?? group.keys.join(" or "));
}

export function assertRequiredParams(
  record: Record<string, unknown> | undefined,
  groups: readonly RequiredParamGroup[],
  toolName: string,
): void {
  if (!record) {
    throw parameterValidationError(`Missing parameters for ${toolName}`);
  }

  const missingLabels = missingRequiredParamLabels(record, groups);

  if (missingLabels.length > 0) {
    if (
      toolName === "edit" &&
      missingLabels.length === 1 &&
      missingLabels[0] === "edits" &&
      Array.isArray(record.edits)
    ) {
      const index = record.edits.findIndex(
        (edit: unknown) => getToolParamsRecord(edit)?.oldText === "",
      );
      if (index !== -1) {
        throw parameterValidationError(`edits[${index}].oldText must be a non-empty string`);
      }
    }
    const joined = missingLabels.join(", ");
    const noun = missingLabels.length === 1 ? "parameter" : "parameters";
    const receivedHint = formatReceivedParamHint(record, groups);
    throw parameterValidationError(`Missing required ${noun}: ${joined}${receivedHint}`);
  }
}

export function wrapToolParamValidation(
  tool: AnyAgentTool,
  requiredParamGroups: readonly RequiredParamGroup[],
  cwd?: string,
): AnyAgentTool {
  return {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const record = getToolParamsRecord(params);
      const normalizedRecord = record
        ? await normalizeFileToolPathParamsFromKeys(record, ["path"], cwd, undefined, signal)
        : record;
      assertRequiredParams(normalizedRecord, requiredParamGroups, tool.name);
      return tool.execute(toolCallId, normalizedRecord ?? params, signal, onUpdate);
    },
  };
}
