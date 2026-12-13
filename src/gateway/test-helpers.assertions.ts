import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect } from "vitest";
import { escapeRegExp } from "../shared/regexp.js";

export { isRecord };

export function requireGatewayRecord(value: unknown, label: string): Record<string, unknown> {
  expect(isRecord(value), `${label} must be an object`).toBe(true);
  return value as Record<string, unknown>;
}

export function expectRecordFields(
  value: unknown,
  label: string,
  expected: Record<string, unknown>,
): Record<string, unknown> {
  const record = requireGatewayRecord(value, label);
  for (const [key, expectedValue] of Object.entries(expected)) {
    expect(record[key], `${label}.${key}`).toEqual(expectedValue);
  }
  return record;
}

export function configReloadFailureLine(headline: string): unknown {
  return expect.stringMatching(new RegExp(`^${escapeRegExp(headline)}(?:\\n|$)`, "u"));
}
