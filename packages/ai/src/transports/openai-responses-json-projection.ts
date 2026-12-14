import { isProxy } from "node:util/types";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getAiTransportHost } from "../host.js";
import { isSanitizedFrozenResponsesInput } from "./responses-image-payload-sanitizer.js";

const canonicalFrozenJson = new WeakSet<object>();

// Keep text by reference instead of encoding/parsing it solely for comparison.
// Hook-provided opaque values still use native JSON, including the property's key.
export function projectJsonValue(
  value: unknown,
  key: string,
  ancestors: Map<object, boolean>,
  projections?: Map<object, unknown>,
): unknown {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value + 0 : null;
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (value === undefined || typeof value === "symbol") {
    return undefined;
  }
  if (
    typeof value !== "object" ||
    isProxy(value) ||
    Object.getPrototypeOf(value) !== (Array.isArray(value) ? Array.prototype : Object.prototype) ||
    "toJSON" in value ||
    ancestors.has(value)
  ) {
    // Native JSON can invoke a dynamic serializer even for a frozen graph (for example BigInt).
    for (const ancestor of ancestors.keys()) {
      ancestors.set(ancestor, false);
    }
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- Preserve JSON/toJSON semantics, not object identity.
    const projected: Record<string, unknown> = JSON.parse(
      JSON.stringify({ __proto__: null, [key]: value }),
    );
    return Object.hasOwn(projected, key) ? projected[key] : undefined;
  }
  if (projections && canonicalFrozenJson.has(value)) {
    return value;
  }
  const cached = projections?.get(value);
  if (cached !== undefined) {
    return cached;
  }
  const immutable =
    projections &&
    Object.isFrozen(value) &&
    getAiTransportHost().immutableData?.isDeeplyFrozenPlainData(value);
  let unchanged = Boolean(immutable);
  ancestors.set(value, true);
  try {
    let result: unknown[] | Record<string, unknown>;
    if (Array.isArray(value)) {
      result = [];
      const length = value.length;
      for (let index = 0; index < length; index++) {
        const source: unknown = value[index];
        const member = projectJsonValue(source, String(index), ancestors, projections) ?? null;
        unchanged &&= Object.is(member, source) && Object.hasOwn(value, index);
        result.push(member);
      }
    } else {
      result = {};
      for (const name of Object.keys(value)) {
        const source: unknown = Reflect.get(value, name);
        const member = projectJsonValue(source, name, ancestors, projections);
        unchanged &&= member !== undefined && Object.is(member, source);
        if (member !== undefined) {
          if (name in result) {
            // Match JSON's own data properties, including __proto__ and inherited setters.
            Object.defineProperty(result, name, {
              value: member,
              enumerable: true,
              configurable: true,
              writable: true,
            });
          } else {
            result[name] = member;
          }
        }
      }
    }
    if (immutable && ancestors.get(value)) {
      if (unchanged) {
        canonicalFrozenJson.add(value);
        return value;
      }
      projections?.set(value, result);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

export function projectJsonObject(value: object, projections?: Map<object, unknown>): unknown {
  const projected = projectJsonValue(value, "", new Map(), projections);
  // A root toJSON returning undefined was not valid JSON either.
  return projected === undefined ? JSON.parse("undefined") : projected;
}

export function projectJsonPair(left: object, right: object): [unknown, unknown] {
  const projections = new Map<object, unknown>();
  return [projectJsonObject(left, projections), projectJsonObject(right, projections)];
}

// Projection already owns JSON semantics and rejects cycles. Comparing its data
// needs no generic comparator's key arrays, descriptors or cycle bookkeeping.
export function projectedJsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index++) {
      if (!projectedJsonEqual(left[index], right[index])) {
        return false;
      }
    }
    return true;
  }
  if (!isRecord(left) || !isRecord(right)) {
    return false;
  }
  let keys = 0;
  for (const key in left) {
    if (Object.hasOwn(left, key)) {
      if (
        !Object.prototype.propertyIsEnumerable.call(right, key) ||
        !projectedJsonEqual(left[key], right[key])
      ) {
        return false;
      }
      keys++;
    }
  }
  for (const key in right) {
    if (Object.hasOwn(right, key)) {
      keys--;
    }
  }
  return keys === 0;
}

export function jsonValuesEqual(left: object, right: object): boolean {
  const [projectedLeft, projectedRight] = projectJsonPair(left, right);
  return projectedJsonEqual(projectedLeft, projectedRight);
}

/** Conversion owns immutable wire items; an unchanged prefix keeps their identity. */
export function hasSameResponsesInputPrefix(
  previous: readonly unknown[],
  current: readonly unknown[],
): boolean {
  const immutable = getAiTransportHost().immutableData;
  for (let index = 0; index < previous.length; index++) {
    const item = previous[index];
    const next = current[index];
    if (!item || typeof item !== "object") {
      return false;
    }
    if (
      item !== next ||
      !(isSanitizedFrozenResponsesInput(item) || immutable?.isDeeplyFrozenPlainData(item))
    ) {
      return false;
    }
  }
  return true;
}
