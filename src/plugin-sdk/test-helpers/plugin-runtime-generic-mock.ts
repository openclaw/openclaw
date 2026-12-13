import { vi } from "vitest";

type GenericMockProcedure = (...args: never[]) => unknown;

export function createGenericMock<T extends GenericMockProcedure>(
  implementation?: T | GenericMockProcedure,
): T {
  return (implementation ? vi.fn(implementation) : vi.fn()) as ReturnType<typeof vi.fn> & T;
}
