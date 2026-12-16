import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionObserverDigestPersister } from "./session-observer-persistence.js";
import { createObserverState } from "./session-observer-state.test-support.js";

const digest = {
  sessionKey: "agent:main:session-1",
  runId: "run-1",
  revision: 1,
  updatedAt: 0,
  headline: "Checking files",
  health: "on-track" as const,
};

afterEach(() => vi.restoreAllMocks());

describe("session observer digest persistence", () => {
  it("does not let preamble persistence throttle the first model digest", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const persistDigest = vi.fn(async () => true);
    const persist = createSessionObserverDigestPersister({
      persistDigest,
      stillCurrent: () => () => true,
      onMissingEntry: vi.fn(),
      onError: vi.fn(),
    });
    const session = createObserverState();

    await persist(session, digest, false, "preamble");
    now = 1_000;
    await persist(session, { ...digest, revision: 2, headline: "Reviewing implementation" }, false);
    now = 2_000;
    await persist(session, { ...digest, revision: 3, headline: "Still reviewing" }, false);

    expect(persistDigest).toHaveBeenCalledTimes(2);
  });
});
