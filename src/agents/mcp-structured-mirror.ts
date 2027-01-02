import { stableStringify } from "@openclaw/normalization-core";

const MAX_STRUCTURAL_DEPTH = 128;

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareParsedJson(parsed: unknown, target: unknown, depth: number): boolean | undefined {
  if (depth > MAX_STRUCTURAL_DEPTH) {
    return undefined;
  }
  if (typeof parsed === "number" && !Number.isFinite(parsed)) {
    return undefined;
  }
  if (typeof target === "number") {
    if (!Number.isFinite(target)) {
      return undefined;
    }
    return typeof parsed === "number" && parsed === target;
  }
  if (target === null || typeof target === "boolean" || typeof target === "string") {
    return parsed === target;
  }
  if (target === undefined || typeof target !== "object") {
    return undefined;
  }
  if (Array.isArray(target)) {
    if (!Array.isArray(parsed) || parsed.length !== target.length) {
      return false;
    }
    for (let i = 0; i < target.length; i += 1) {
      const eq = compareParsedJson(parsed[i], target[i], depth + 1);
      if (eq !== true) {
        return eq;
      }
    }
    return true;
  }
  if (!isPlainJsonObject(target)) {
    return undefined;
  }
  if (!isPlainJsonObject(parsed)) {
    return false;
  }
  const targetKeys = Object.keys(target);
  const parsedKeys = Object.keys(parsed);
  if (targetKeys.length !== parsedKeys.length) {
    return false;
  }
  for (const key of targetKeys) {
    if (!Object.hasOwn(parsed, key)) {
      return false;
    }
    const eq = compareParsedJson(parsed[key], target[key], depth + 1);
    if (eq !== true) {
      return eq;
    }
  }
  return true;
}

export function createMcpStructuredContentMirrorMatcher(
  structuredContent: Record<string, unknown>,
  precomputedCanonical?: string,
): (text: string) => boolean {
  const [onlyKey, ...otherKeys] = Object.keys(structuredContent);
  const wrapped =
    onlyKey !== undefined && otherKeys.length === 0 ? structuredContent[onlyKey] : undefined;
  let canonical: string | undefined;
  let canonicalWrapped: string | undefined;
  return (text) => {
    if (typeof wrapped === "string" && text === wrapped) {
      return true;
    }
    if (precomputedCanonical !== undefined && text === precomputedCanonical) {
      return true;
    }
    try {
      const parsedValue: unknown = JSON.parse(text);
      const directMatch = compareParsedJson(parsedValue, structuredContent, 0);
      if (directMatch === true) {
        return true;
      }
      const wrappedMatch =
        wrapped !== undefined ? compareParsedJson(parsedValue, wrapped, 0) : false;
      if (wrappedMatch === true) {
        return true;
      }
      if (directMatch === false && wrappedMatch === false) {
        return false;
      }
      const parsed = stableStringify(parsedValue);
      return (
        parsed === (canonical ??= stableStringify(structuredContent)) ||
        (wrapped !== undefined && parsed === (canonicalWrapped ??= stableStringify(wrapped)))
      );
    } catch {
      return false;
    }
  };
}
