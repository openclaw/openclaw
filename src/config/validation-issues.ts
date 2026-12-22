import { asOptionalObjectRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import type { z } from "zod";
import type { JsonSchemaValidationError } from "../plugins/schema-validator.js";
import { unsupportedSecretRefSurfacePolicy } from "../secrets/unsupported-surface-policy.js";
import { appendAllowedValuesHint, summarizeAllowedValues } from "./allowed-values.js";
import type { ConfigValidationIssue } from "./types.js";
import { coerceSecretRef } from "./types.secrets.js";

type ConfigPathSegment = string | number;
const SECRETREF_POLICY_DOC_URL = "https://docs.openclaw.ai/reference/secretref-credential-surface";

function toConfigPathSegments(path: readonly PropertyKey[]): ConfigPathSegment[] {
  return path.filter((segment): segment is ConfigPathSegment => typeof segment !== "symbol");
}

export function withConfigIssuePath(
  issue: ConfigValidationIssue,
  pathSegments: readonly ConfigPathSegment[],
  unknownSettings?: ConfigValidationIssue["unknownSettings"],
): ConfigValidationIssue {
  Object.defineProperty(issue, "pathSegments", { value: [...pathSegments] });
  if (unknownSettings) {
    Object.defineProperty(issue, "unknownSettings", { value: unknownSettings });
  }
  return issue;
}

export function mapJsonSchemaIssueToConfigIssue(
  error: JsonSchemaValidationError,
  base: readonly ConfigPathSegment[],
  value: unknown,
  message: string,
  pluginId?: string,
): ConfigValidationIssue {
  const path = base.join(".");
  const issue = {
    path: !error.path || error.path === "<root>" ? path : `${path}.${error.path}`,
    message,
    allowedValues: error.allowedValues,
    allowedValuesHiddenCount: error.allowedValuesHiddenCount,
  };
  const keys = error.additionalProperties;
  if (!error.valuePath) {
    return issue;
  }
  const segments = [...base];
  let parent = value;
  for (const key of error.valuePath) {
    segments.push(Array.isArray(parent) ? Number(key) : key);
    parent = asOptionalObjectRecord(parent)?.[key];
  }
  return withConfigIssuePath(issue, segments, keys ? { keys, pluginId } : undefined);
}

function appendNumericBoundHint(message: string, record: z.core.$ZodIssue): string {
  if ((record.code !== "too_big" && record.code !== "too_small") || record.origin !== "number") {
    return message;
  }
  if (record.code === "too_big" && typeof record.maximum === "number") {
    return record.inclusive === true
      ? `${message} (maximum: ${record.maximum})`
      : `${message} (must be less than ${record.maximum})`;
  }
  if (record.code === "too_small" && typeof record.minimum === "number") {
    return record.inclusive === true
      ? `${message} (minimum: ${record.minimum})`
      : `${message} (must be greater than ${record.minimum})`;
  }
  return message;
}

function collectAllowedValuesFromIssue(issue: z.core.$ZodIssue): unknown[] | undefined {
  if (issue.code === "invalid_value") {
    return issue.values;
  }
  if (issue.code === "invalid_type") {
    return issue.expected === "boolean" ? [true, false] : undefined;
  }
  if (issue.code !== "invalid_union") {
    return [];
  }
  if (issue.errors.length === 0) {
    return undefined;
  }
  const collected: unknown[] = [];
  for (const branch of issue.errors) {
    if (branch.length === 0) {
      return undefined;
    }
    const branchStart = collected.length;
    for (const branchIssue of branch) {
      const values = collectAllowedValuesFromIssue(branchIssue);
      if (!values) {
        return undefined;
      }
      collected.push(...values);
    }
    if (collected.length === branchStart) {
      return undefined;
    }
  }
  return collected;
}

function isRouteTypeMismatchIssue(issue: z.core.$ZodIssue): boolean {
  const issuePath = toConfigPathSegments(issue.path);
  return (
    issuePath.length === 1 &&
    issuePath[0] === "type" &&
    issue.code === "invalid_value" &&
    issue.values.includes("route")
  );
}

function extractSpecificUnionIssue(
  record: z.core.$ZodIssueInvalidUnion,
  parentPathSegments: readonly ConfigPathSegment[],
): ConfigValidationIssue | null {
  const issuePath = toConfigPathSegments(record.path);
  const binding = issuePath[0] === "bindings" && typeof issuePath[1] === "number";
  let matchingBranchIssue: z.core.$ZodIssue | null = null;
  let sawRouteTypeMismatch = false;
  for (const branch of record.errors) {
    if (binding && branch.some(isRouteTypeMismatchIssue)) {
      sawRouteTypeMismatch = true;
      continue;
    }
    if (!binding && branch.every((issue) => issue.code === "invalid_type" && !issue.path.length)) {
      continue;
    }
    let branchBestIssue: z.core.$ZodIssue | null = null;
    for (const issue of branch) {
      const issuePathLen = toConfigPathSegments(issue.path).length;
      const bestPathLen = branchBestIssue ? toConfigPathSegments(branchBestIssue.path).length : -1;
      if (
        issuePathLen > bestPathLen ||
        (issuePathLen === bestPathLen &&
          issue.code === "unrecognized_keys" &&
          branchBestIssue?.code !== "unrecognized_keys")
      ) {
        branchBestIssue = issue;
      }
    }
    if (!branchBestIssue) {
      continue;
    }
    if (matchingBranchIssue) {
      return null;
    }
    matchingBranchIssue = branchBestIssue;
  }
  if (
    (binding && !sawRouteTypeMismatch) ||
    !matchingBranchIssue ||
    (toConfigPathSegments(matchingBranchIssue.path).length === 0 &&
      (!binding || matchingBranchIssue.code !== "unrecognized_keys"))
  ) {
    return null;
  }
  const fullPathSegments = [
    ...parentPathSegments,
    ...toConfigPathSegments(matchingBranchIssue.path),
  ];
  if (!binding || matchingBranchIssue.code === "unrecognized_keys") {
    return mapZodIssueToConfigIssue({ ...matchingBranchIssue, path: fullPathSegments });
  }
  return withConfigIssuePath(
    { path: fullPathSegments.join("."), message: matchingBranchIssue.message },
    fullPathSegments,
  );
}

export function mapZodIssueToConfigIssue(issue: z.core.$ZodIssue): ConfigValidationIssue {
  const pathSegments = toConfigPathSegments(issue.path);
  const path = pathSegments.join(".");
  if (issue.code === "unrecognized_keys") {
    return withConfigIssuePath({ path, message: issue.message }, pathSegments, {
      keys: issue.keys,
    });
  }
  const enrichedMessage = appendNumericBoundHint(issue.message, issue);
  const allowedValuesSummary = summarizeAllowedValues(collectAllowedValuesFromIssue(issue) ?? []);

  if (issue.code === "invalid_union" && !allowedValuesSummary) {
    const betterIssue = extractSpecificUnionIssue(issue, pathSegments);
    if (betterIssue) {
      return betterIssue;
    }
  }
  if (!allowedValuesSummary) {
    return withConfigIssuePath({ path, message: enrichedMessage }, pathSegments);
  }
  return withConfigIssuePath(
    {
      path,
      message: appendAllowedValuesHint(enrichedMessage, allowedValuesSummary),
      allowedValues: allowedValuesSummary.values,
      allowedValuesHiddenCount: allowedValuesSummary.hiddenCount,
    },
    pathSegments,
  );
}

function formatUnsupportedMutableSecretRefMessage(path: string): string {
  return [
    `SecretRef objects are not supported at ${path}.`,
    "This credential is runtime-mutable or runtime-managed and must stay a plain string value.",
    'Use a plain string (env template strings like "${MY_VAR}" are allowed).',
    `See ${SECRETREF_POLICY_DOC_URL}.`,
  ].join(" ");
}

export function collectUnsupportedSecretRefPolicyIssues(raw: unknown): ConfigValidationIssue[] {
  const issues: ConfigValidationIssue[] = [];
  for (const candidate of unsupportedSecretRefSurfacePolicy.collectConfigCandidates(raw)) {
    if (isRecord(candidate.value) && coerceSecretRef(candidate.value)) {
      issues.push({
        path: candidate.path,
        message: formatUnsupportedMutableSecretRefMessage(candidate.path),
      });
    }
  }
  return issues;
}

function formatFilteredUnrecognizedKeyMessage(message: string, keys: string[]): string {
  const quotedKeys = keys.map((key) => `"${key}"`).join(", ");
  if (/must not have additional properties/i.test(message)) {
    return `must not have additional properties: ${quotedKeys}`;
  }
  return keys.length === 1 ? `Unrecognized key: ${quotedKeys}` : `Unrecognized keys: ${quotedKeys}`;
}

function filterUnsupportedMutableSecretRefSchemaIssue(params: {
  issue: ConfigValidationIssue;
  policyIssue: ConfigValidationIssue;
}): ConfigValidationIssue | null {
  const { issue, policyIssue } = params;
  if (issue.path === policyIssue.path) {
    return /expected string, received object/i.test(issue.message) ? null : issue;
  }
  if (!issue.path || !policyIssue.path || !policyIssue.path.startsWith(`${issue.path}.`)) {
    return issue;
  }
  const childKey = policyIssue.path.slice(issue.path.length + 1).split(".")[0];
  if (!childKey || !issue.unknownSettings?.keys.includes(childKey)) {
    return issue;
  }
  const remainingKeys = issue.unknownSettings.keys.filter((key) => key !== childKey);
  if (!remainingKeys.length) {
    return null;
  }
  return withConfigIssuePath(
    { ...issue, message: formatFilteredUnrecognizedKeyMessage(issue.message, remainingKeys) },
    issue.pathSegments ?? [],
    { ...issue.unknownSettings, keys: remainingKeys },
  );
}

export function mergeUnsupportedMutableSecretRefIssues(
  policyIssues: ConfigValidationIssue[],
  schemaIssues: ConfigValidationIssue[],
): ConfigValidationIssue[] {
  if (policyIssues.length === 0) {
    return schemaIssues;
  }
  const filteredSchemaIssues = schemaIssues.flatMap((issue) => {
    let filteredIssue: ConfigValidationIssue | null = issue;
    for (const policyIssue of policyIssues) {
      if (!filteredIssue) {
        return [];
      }
      filteredIssue = filterUnsupportedMutableSecretRefSchemaIssue({
        issue: filteredIssue,
        policyIssue,
      });
    }
    return filteredIssue ? [filteredIssue] : [];
  });
  return [...policyIssues, ...filteredSchemaIssues];
}
