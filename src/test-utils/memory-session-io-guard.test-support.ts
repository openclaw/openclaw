import { vi } from "vitest";

export function sqlite(message: string) {
  return async (importOriginal: () => Promise<typeof import("node:sqlite")>) => ({
    ...(await importOriginal()),
    DatabaseSync: vi.fn(function () {
      throw new Error(message);
    }),
  });
}

export function worker(message: string) {
  return async (importOriginal: () => Promise<typeof import("node:worker_threads")>) => ({
    ...(await importOriginal()),
    Worker: vi.fn(function () {
      throw new Error(message);
    }),
  });
}
