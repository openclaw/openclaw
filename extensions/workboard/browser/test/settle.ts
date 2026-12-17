import { flush } from "solid-js";
import { vi } from "vitest";

export async function afterWorkboardUpdate<T>(read: () => T): Promise<T> {
  await vi.advanceTimersByTimeAsync(0);
  flush();
  return read();
}
