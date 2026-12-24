import { vi } from "vitest";

export function freezeProcess(ms: number): void {
  const thawedAt = performance.now() + ms;
  const clock = vi.spyOn(performance, "now").mockReturnValue(thawedAt);
  try {
    vi.advanceTimersByTime(ms);
  } finally {
    clock.mockRestore();
  }
}
