import { expect } from "vitest";

export function expectPartialCall(mock: unknown, shape: object) {
  expect(mock).toHaveBeenCalledWith(expect.objectContaining(shape));
}
