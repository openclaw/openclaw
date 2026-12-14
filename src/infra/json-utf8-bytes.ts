function tryJsonStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function jsonUnserializableBytes(value: unknown): number {
  if (value === undefined) {
    return Buffer.byteLength("undefined", "utf8");
  }
  return Number.POSITIVE_INFINITY;
}

export function jsonUtf8Bytes(value: unknown): number {
  const json = tryJsonStringify(value);
  return json === undefined ? jsonUnserializableBytes(value) : Buffer.byteLength(json, "utf8");
}

export function stringifyJsonWithUtf8Bytes(value: unknown): {
  bytes: number;
  json: string | undefined;
} {
  const json = tryJsonStringify(value);
  return {
    bytes: json === undefined ? jsonUnserializableBytes(value) : Buffer.byteLength(json, "utf8"),
    json,
  };
}

export type BoundedJsonUtf8Bytes = {
  bytes: number;
  complete: boolean;
};

export function jsonUtf8BytesOrInfinity(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string"
      ? Buffer.byteLength(serialized, "utf8")
      : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

// oxlint-disable-next-line eslint/no-control-regex -- JSON escapes every C0 control character.
const JSON_STRING_ESCAPES = /["\\\u0000-\u001f\ud800-\udfff]/gu;

export function jsonStringByteLengthUpToLimit(
  value: string,
  remainingBytes: number,
  utf16 = false,
): number {
  if (value.length + 2 > remainingBytes) {
    return remainingBytes + 1;
  }
  let bytes = (utf16 ? value.length : Buffer.byteLength(value, "utf8")) + 2;
  if (bytes > remainingBytes) {
    return remainingBytes + 1;
  }
  for (const character of value.match(JSON_STRING_ESCAPES) ?? []) {
    const code = character.charCodeAt(0);
    bytes +=
      code >= 0xd800 ? (utf16 ? 5 : 3) : code < 0x20 && !"\b\t\n\f\r".includes(character) ? 5 : 1;
  }
  return bytes;
}

export function firstEnumerableOwnKeys(value: object, maxKeys: number): string[] {
  const keys: string[] = [];
  for (const key in value as Record<string, unknown>) {
    if (!Object.prototype.propertyIsEnumerable.call(value, key)) {
      continue;
    }
    keys.push(key);
    if (keys.length >= maxKeys) {
      break;
    }
  }
  return keys;
}

export function boundedJsonUtf8Bytes(value: unknown, maxBytes: number): BoundedJsonUtf8Bytes {
  return countBoundedJson(value, maxBytes, false);
}

export function boundedJsonUtf16Length(value: unknown, limit: number): number {
  return countBoundedJson(value, limit, true).bytes;
}

function countBoundedJson(value: unknown, maxBytes: number, utf16: boolean): BoundedJsonUtf8Bytes {
  let bytes = 0;
  let seen: WeakSet<object> | undefined;

  const add = (amount: number): void => {
    bytes += amount;
    if (bytes > maxBytes) {
      throw new Error("json_byte_limit_exceeded");
    }
  };

  const visit = (entry: unknown, inArray: boolean): void => {
    if (entry === null) {
      add(4);
      return;
    }
    switch (typeof entry) {
      case "string":
        add(jsonStringByteLengthUpToLimit(entry, maxBytes - bytes, utf16));
        return;
      case "number":
        add(Number.isFinite(entry) ? String(entry).length : 4);
        return;
      case "boolean":
        add(entry ? 4 : 5);
        return;
      case "undefined":
      case "function":
      case "symbol":
        if (inArray) {
          add(4);
        }
        return;
      case "bigint":
        throw new Error("json_byte_length_unsupported");
      case "object":
        break;
    }

    const objectEntry = entry as object;
    if ((seen ??= new WeakSet<object>()).has(objectEntry)) {
      throw new Error("json_byte_length_circular");
    }
    if (
      typeof (objectEntry as { toJSON?: unknown }).toJSON === "function" &&
      !(objectEntry instanceof Date)
    ) {
      throw new Error("json_byte_length_custom_to_json");
    }
    seen.add(objectEntry);
    try {
      if (objectEntry instanceof Date) {
        visit(objectEntry.toJSON(), inArray);
        return;
      }
      const array = Array.isArray(objectEntry);
      add(1);
      if (array) {
        for (let index = 0; index < objectEntry.length; index += 1) {
          if (index > 0) {
            add(1);
          }
          visit(objectEntry[index], true);
        }
      } else {
        let wroteField = false;
        const record = objectEntry as Record<string, unknown>;
        for (const key in record) {
          if (!Object.prototype.propertyIsEnumerable.call(record, key)) {
            continue;
          }
          const field = record[key];
          if (field === undefined || typeof field === "function" || typeof field === "symbol") {
            continue;
          }
          if (wroteField) {
            add(1);
          }
          wroteField = true;
          add(jsonStringByteLengthUpToLimit(key, maxBytes - bytes, utf16));
          add(1);
          visit(field, false);
        }
      }
      add(1);
    } finally {
      seen.delete(objectEntry);
    }
  };

  try {
    visit(value, false);
    return { bytes, complete: true };
  } catch {
    return { bytes: Math.max(bytes, maxBytes + 1), complete: false };
  }
}
