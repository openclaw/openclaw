import { isProxy } from "node:util/types";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isOwnedTranscriptPayload, retainOwnedTranscriptPayload } from "./transcript-json.js";

// V8's SlicedString and ConsString minimum length is 13 code units; Bun has no such guarantee.
const MIN_DETACH_STRING_LENGTH = process.versions.bun ? 0 : 13;

function needsStringDetachment(value: unknown): value is string {
  return typeof value === "string" && value.length >= MIN_DETACH_STRING_LENGTH;
}

type TranscriptJsonAdmission = {
  objects: Map<object, object>;
  sourceText: string;
  detachedText: string;
};

/** Preserve ordinary transcript objects while admitting their JSON storage shape. */
export function normalizeTranscriptJsonValue(value: unknown, key: string): unknown {
  if (value && typeof value === "object" && isOwnedTranscriptPayload(value)) {
    return value;
  }
  const objects = new Map<object, object>();
  const admission = { objects, sourceText: "", detachedText: "" };
  if (requiresNativeJson(value, objects)) {
    // SDK v2026.9.8 accepts arbitrary custom data. Finish its observable serialization
    // before changing any sibling that a getter or toJSON could inspect.
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- Preserve native JSON/toJSON semantics.
    const projected: unknown = JSON.parse(JSON.stringify({ __proto__: null, [key]: value }));
    const normalized =
      isRecord(projected) && Object.hasOwn(projected, key) ? projected[key] : undefined;
    return normalizePlainJson(normalized, admission, false);
  }
  return normalizePlainJson(value, admission);
}

function requiresNativeJson(value: unknown, ancestors: Map<object, object>): boolean {
  if (value === null || typeof value !== "object") {
    return typeof value === "bigint" || typeof value === "function";
  }
  // Admission already checked and sealed the entire payload, including its descendants.
  if (isOwnedTranscriptPayload(value)) {
    return false;
  }
  if (isProxy(value)) {
    return true;
  }
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (
    prototype !== (array ? Array.prototype : Object.prototype) ||
    "toJSON" in value ||
    ancestors.has(value)
  ) {
    return true;
  }
  ancestors.set(value, value);
  try {
    for (const member of Reflect.ownKeys(value)) {
      if (array && member === "length") {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, member)!;
      if (
        typeof member !== "string" ||
        !descriptor.enumerable ||
        !("value" in descriptor) ||
        (array && (!/^(0|[1-9]\d*)$/.test(member) || Number(member) >= value.length)) ||
        requiresNativeJson(descriptor.value, ancestors)
      ) {
        return true;
      }
    }
    if (array) {
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index) && index in value) {
          return true;
        }
      }
    }
    return false;
  } finally {
    ancestors.delete(value);
  }
}

function normalizePlainJson(
  value: unknown,
  admitted: TranscriptJsonAdmission,
  copyStrings = true,
  retainRoots = true,
): unknown {
  if (value === null || typeof value !== "object") {
    if (copyStrings && needsStringDetachment(value)) {
      // A small slice can otherwise pin an entire tool output. Preserve lone surrogates.
      // Tool output can be mirrored in details. Reuse it without hashing large strings.
      if (value !== admitted.sourceText) {
        admitted.sourceText = value;
        admitted.detachedText = Buffer.from(value, "utf16le").toString("utf16le");
      }
      return admitted.detachedText;
    }
    return typeof value === "number"
      ? Number.isFinite(value)
        ? value || 0
        : null
      : typeof value === "symbol"
        ? undefined
        : value;
  }
  if (isOwnedTranscriptPayload(value)) {
    return value;
  }
  const previous = admitted.objects.get(value);
  if (previous !== undefined) {
    return previous;
  }
  const array = Array.isArray(value);
  const keys = array ? undefined : Object.keys(value);
  const mutable = Object.isExtensible(value);
  let normalized = value;
  const length = array ? value.length : keys!.length;
  for (let index = 0; index < length; index++) {
    const member = array ? String(index) : keys![index]!;
    const descriptor = Object.getOwnPropertyDescriptor(value, member);
    const current: unknown = descriptor?.value;
    const next = normalizePlainJson(current, admitted, copyStrings, false);
    const retained = array && next === undefined ? null : next;
    if (retained && typeof retained === "object") {
      Object.freeze(retained);
      if (retainRoots) {
        retainOwnedTranscriptPayload(retained);
      }
    }
    // Equal string contents do not imply equal backing-store ownership.
    if (
      !(copyStrings && needsStringDetachment(current)) &&
      Object.is(current, retained) &&
      (retained !== undefined || !descriptor)
    ) {
      continue;
    }
    if (
      normalized === value &&
      (!mutable || (descriptor && (!descriptor.configurable || !descriptor.writable)))
    ) {
      normalized = array ? value.slice() : { ...value };
    }
    if (retained === undefined) {
      Reflect.deleteProperty(normalized, member);
    } else {
      Object.defineProperty(normalized, member, {
        value: retained,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  // Key by the source so aliases into frozen containers share the same replacement.
  admitted.objects.set(value, normalized);
  return normalized;
}
