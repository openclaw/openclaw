import { createMemorySearchDeadlineControl } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPausedDeadline } from "./paused-deadline.js";

function startEmbeddingDeadline(
  timeoutMs: number,
  control?: ReturnType<typeof createMemorySearchDeadlineControl>,
) {
  const expire = vi.fn();
  const deadline = createPausedDeadline({
    kind: "embedding",
    timeoutMs,
    signal: new AbortController().signal,
    control,
    expire,
  });
  deadline.start();
  return { deadline, expire };
}

describe("createPausedDeadline", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not treat a wall-clock jump as an expired embedding pause budget", () => {
    vi.useFakeTimers();
    const wall = Date.now();
    const { deadline, expire } = startEmbeddingDeadline(5_000);
    vi.spyOn(Date, "now").mockReturnValue(wall + 120_000);
    expect(deadline.isExpired()).toBe(false);
    expect(expire).not.toHaveBeenCalled();
    deadline.close();
  });

  it("keeps remaining embedding budget when pause accounting sees a wall-clock jump", () => {
    vi.useFakeTimers();
    let mono = 1_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => mono);
    const wall = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(wall);
    const control = createMemorySearchDeadlineControl();
    const { deadline, expire } = startEmbeddingDeadline(10_000, control);
    mono += 1_000;
    vi.spyOn(Date, "now").mockReturnValue(wall + 120_000);
    control.report("pause");
    expect(expire).not.toHaveBeenCalled();
    control.report("resume");
    expect(deadline.isExpired()).toBe(false);
    deadline.close();
  });
});
