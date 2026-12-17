import { expect } from "vitest";
import { createRequireRecord } from "../../test/helpers/record.js";

const requireRecord = createRequireRecord("record", "message");

function readMockCall(mock: unknown, index: number, missingMessage: string): Array<unknown> {
  const calls = (mock as { mock?: { calls?: Array<Array<unknown>> } }).mock?.calls ?? [];
  const call = calls.at(index);
  if (!call) {
    throw new Error(missingMessage);
  }
  return call;
}

/** Returns a mock call with a useful failure when the call is missing. */
export function mockCall(mock: unknown, index = 0): Array<unknown> {
  return readMockCall(mock, index, `Expected mock call ${index + 1}`);
}

export function mockFirstObjectArg(mock: unknown): Record<string, unknown> {
  const [arg] = mockCall(mock);
  if (!arg || typeof arg !== "object") {
    throw new Error("expected first mock argument object");
  }
  return arg as Record<string, unknown>;
}

export function mockFirstRecordArg(
  mock: { mock: { calls: readonly unknown[][] } },
  label: string,
  invalidArgumentMessage = `expected ${label} input to be an object`,
): Record<string, unknown> {
  const [arg] = readMockCall(mock, 0, `expected ${label} call`);
  return requireRecord(arg, invalidArgumentMessage);
}

export function expectObjectFields(
  value: unknown,
  expected: Record<string, unknown>,
): Record<string, unknown> {
  if (!value || typeof value !== "object") {
    throw new Error("expected object fields");
  }
  const record = value as Record<string, unknown>;
  for (const [key, expectedValue] of Object.entries(expected)) {
    expect(record[key], key).toEqual(expectedValue);
  }
  return record;
}

export function expectNoCalls(...mocks: unknown[]): void {
  for (const mock of mocks) {
    expect(mock).not.toHaveBeenCalled();
  }
}

export function expectCallCount(count: number, ...mocks: unknown[]): void {
  for (const mock of mocks) {
    expect(mock).toHaveBeenCalledTimes(count);
  }
}
