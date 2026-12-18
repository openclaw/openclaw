import { isRecord } from "@openclaw/normalization-core/record-coerce";

export const SAFE_REASON_CODE = /^[A-Za-z0-9_.:-]{1,120}$/u;

export function readRequiredString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid stability bundle: ${label} must be a string`);
  }
  return value;
}

export function readCodeString(value: unknown, label: string): string {
  const code = readRequiredString(value, label);
  if (!SAFE_REASON_CODE.test(code)) {
    throw new Error(`Invalid stability bundle: ${label} must be a safe diagnostic code`);
  }
  return code;
}

export function readOptionalCodeString(value: unknown, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const code = readRequiredString(value, label);
  return SAFE_REASON_CODE.test(code) ? code : undefined;
}

export function readTimestampString(value: unknown, label: string): string {
  const timestamp = readRequiredString(value, label);
  if (Number.isNaN(new Date(timestamp).getTime())) {
    throw new Error(`Invalid stability bundle: ${label} must be a valid timestamp`);
  }
  return timestamp;
}

export function readTimestampMs(value: unknown, label: string): number {
  const timestamp = readRequiredNumber(value, label);
  if (Number.isNaN(new Date(timestamp).getTime())) {
    throw new Error(`Invalid stability bundle: ${label} must be a valid timestamp`);
  }
  return timestamp;
}

export function readObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Invalid stability bundle: ${label} must be an object`);
  }
  return value;
}

export function readRequiredNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid stability bundle: ${label} must be a finite number`);
  }
  return value;
}

export function readOptionalNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  return readRequiredNumber(value, label);
}

export function readOptionalPositiveInteger(value: unknown, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = readRequiredNumber(value, label);
  return parsed >= 0 ? Math.floor(parsed) : undefined;
}

export function assignOptionalFields<T extends object, K extends keyof T & string>(
  target: T,
  source: Record<string, unknown>,
  label: string,
  fields: readonly K[],
  read: (value: unknown, label: string) => T[K] | undefined,
): void {
  for (const key of fields) {
    const parsed = read(source[key], `${label}.${key}`);
    if (parsed !== undefined) {
      target[key] = parsed;
    }
  }
}

export function readRequiredFields<K extends string, V>(
  source: Record<string, unknown>,
  label: string,
  fields: readonly K[],
  read: (value: unknown, label: string) => V,
): Record<K, V> {
  // SAFETY: every key in fields K is mapped to V
  return Object.fromEntries(fields.map((k) => [k, read(source[k], `${label}.${k}`)])) as Record<
    K,
    V
  >;
}

export function readOptionalFieldsObject<K extends string, V>(
  value: unknown,
  label: string,
  fields: readonly K[],
  read: (value: unknown, label: string) => V | undefined,
  omitEmpty = false,
): Partial<Record<K, V>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const result: Partial<Record<K, V>> = {};
  assignOptionalFields(result, readObject(value, label), label, fields, read);
  return omitEmpty && Object.keys(result).length === 0 ? undefined : result;
}

export function readObjectArray<T>(
  value: unknown,
  label: string,
  readEntry: (source: Record<string, unknown>, label: string) => T | undefined,
  strict = false,
): T[] | undefined {
  if (!Array.isArray(value)) {
    if (strict && value !== undefined) {
      throw new Error(`Invalid stability bundle: ${label} must be an array`);
    }
    return undefined;
  }
  const entries = value.flatMap((entry, index) => {
    const entryLabel = `${label}[${index}]`;
    const parsed = readEntry(readObject(entry, entryLabel), entryLabel);
    return parsed !== undefined ? [parsed] : [];
  });
  return strict && entries.length === 0 ? undefined : entries;
}

export function readNumberMap(value: unknown, label: string): Record<string, number> {
  const source = readObject(value, label);
  const result: Record<string, number> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (!SAFE_REASON_CODE.test(key)) {
      continue;
    }
    result[key] = readRequiredNumber(entry, `${label}.${key}`);
  }
  return result;
}
