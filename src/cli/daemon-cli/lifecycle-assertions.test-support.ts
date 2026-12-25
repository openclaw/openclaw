import { expect } from "vitest";

export { expectPartialCall } from "../../test-utils/expect-partial-call.js";

export function expectNoCalls(...mocks: unknown[]) {
  for (const mock of mocks) {
    expect(mock).not.toHaveBeenCalled();
  }
}
