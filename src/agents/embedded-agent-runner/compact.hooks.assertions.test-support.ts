import { expect, vi, type Mock } from "vitest";

export { expectObjectFields as expectRecordFields } from "../../test-utils/mock-call-assertions.js";

export function mockCallArg(mock: ReturnType<typeof vi.fn>, callIndex = 0, argIndex = 0): unknown {
  const call = mock.mock.calls[callIndex];
  if (!call) {
    throw new Error(`Expected mock call ${callIndex}`);
  }
  return call[argIndex];
}

export function findMockCall(
  mock: ReturnType<typeof vi.fn>,
  predicate: (args: unknown[]) => boolean,
): unknown[] {
  const call = mock.mock.calls.find((entry) => predicate(entry));
  if (!call) {
    throw new Error("Expected matching mock call");
  }
  return call;
}

export function expectCall(mock: Mock, fields: Record<string, unknown>, ...rest: unknown[]) {
  expect(mock).toHaveBeenCalledWith(expect.objectContaining(fields), ...rest);
}
