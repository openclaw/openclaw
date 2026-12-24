import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createSessionActivityNoteState } from "../agents/session-activity-notes.js";
import {
  createDormantSessionObserverRun,
  type SessionObserverState,
} from "./session-observer-model.js";
import { createSessionObserverPreamblePublisher } from "./session-observer-preamble.js";

function state(headline: string): SessionObserverState {
  return {
    ...createSessionActivityNoteState(),
    sessionKey: "agent:main:session-1",
    runId: "run-1",
    agentId: "main",
    startedAt: 0,
    lastActivityAt: 0,
    lastRunAt: 0,
    revision: 1,
    digestCount: 0,
    consecutiveFailures: 0,
    lastDigestNoteSequence: 0,
    previousDigest: {
      sessionKey: "agent:main:session-1",
      runId: "run-1",
      revision: 1,
      updatedAt: 1,
      headline,
      health: "on-track",
    },
    inFlight: false,
    finalPending: false,
  };
}

function fixture(
  headline: string,
  preparePublication?: Parameters<
    typeof createSessionObserverPreamblePublisher
  >[0]["preparePublication"],
) {
  const session = state(headline);
  const publish = vi.fn();
  const persist = vi.fn();
  const publisher = createSessionObserverPreamblePublisher({
    isCurrent: () => true,
    preparePublication,
    broadcast: publish,
    persist,
  });
  onTestFinished(() => publisher.dispose());
  return {
    session,
    persist,
    publish,
    publisher,
    send: (progressText: string, target = session, ts = Date.now()) =>
      publisher.handle(target, {
        runId: "run-1",
        seq: 1,
        stream: "item",
        ts,
        data: { kind: "preamble", progressText },
      }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
});

afterEach(() => vi.useRealTimers());

it("preserves a replacement preamble when an older authority read finishes", async () => {
  const olderRead = Promise.withResolvers<void>();
  const newerRead = Promise.withResolvers<void>();
  const preparations = [olderRead.promise, newerRead.promise];
  const { session, publish, publisher, send } = fixture(
    "Earlier headline",
    async (_session, consume) => {
      const prepared = preparations.shift();
      if (!prepared) {
        throw new Error("Unexpected preamble preparation");
      }
      await prepared;
      consume();
    },
  );
  const older = send("Older preamble");
  publisher.clear(session);
  const newer = send("Newer preamble");
  try {
    olderRead.resolve();
    await older;
    newerRead.resolve();
    await newer;
    expect(publish).toHaveBeenCalledOnce();
    expect(session.previousDigest).toMatchObject({ headline: "Newer preamble", revision: 2 });
  } finally {
    olderRead.resolve();
    newerRead.resolve();
    await Promise.allSettled([older, newer]);
  }
});

it.each(["restored", "richer", "revived"] as const)(
  "does not replay a remembered preamble after a %s digest",
  async (mode) => {
    const { session, publish, publisher, send } = fixture(
      mode === "restored" ? "Checking files" : "Earlier headline",
    );
    await send("Checking files");
    const target = mode === "revived" ? state("Reviewing the implementation") : session;
    target.lastCompletedPreamble = session.lastCompletedPreamble;
    if (mode === "richer") {
      publisher.clear(session);
    }
    if (mode !== "revived") {
      Object.assign(session.previousDigest!, {
        revision: 2,
        headline: "Reviewing the implementation",
        updatedAt: 2_000,
      });
    }
    await send("Checking files", target, mode === "revived" ? 2_000 : 2_001);
    expect(target.lastCompletedPreamble?.headline).toBe("Checking files");
    expect(publish).toHaveBeenCalledTimes(mode === "restored" ? 0 : 1);
  },
);

it("replays a queued preamble after dormant-state revival", async () => {
  const { session: original, publish, publisher, send } = fixture("Earlier headline");
  await send("Published headline");
  vi.setSystemTime(1_100);
  await send("Queued headline");
  const dormant = createDormantSessionObserverRun(original);
  publisher.clear(original);

  expect(dormant.lastCompletedPreamble?.headline).toBe("Published headline");
  const revived = state("Published headline");
  revived.lastCompletedPreamble = dormant.lastCompletedPreamble;
  await send("Queued headline", revived);

  expect(publish).toHaveBeenCalledTimes(2);
  expect(revived.previousDigest?.headline).toBe("Queued headline");
});

it("saves an unfinished live headline once when a model digest intervenes", async () => {
  const { session, publisher, persist } = fixture("Previous work");
  const send = (phase: string, itemId = "first", progressText = "Checking files") =>
    publisher.handle(session, {
      runId: session.runId,
      seq: 1,
      stream: "item",
      ts: Date.now(),
      data: { kind: "preamble", phase, itemId, progressText },
    });
  await send("update");
  publisher.clear(session);
  session.previousDigest = state("Reviewing the implementation").previousDigest;
  await send("end");
  await send("end");
  expect(persist).toHaveBeenCalledTimes(1);
  expect(persist).toHaveBeenCalledWith(
    session,
    expect.objectContaining({ headline: "Checking files" }),
  );
  publisher.clear(session);
  session.previousDigest = state("Checking another task").previousDigest;
  await send("end");
  expect(persist).toHaveBeenCalledTimes(1);
  await send("update", "second", "Checking");
  await send("end", "second");
  expect(persist).toHaveBeenCalledTimes(2);
  expect(session.previousDigest?.headline).toBe("Checking files");
});

it("finishes a second ID-less stream with the same text without replaying its end", async () => {
  const { session, publisher, persist, publish } = fixture("Previous work");
  const send = (phase: string, progressText: string) =>
    publisher.handle(session, {
      runId: session.runId,
      seq: 1,
      stream: "item",
      ts: Date.now(),
      data: { kind: "preamble", phase, progressText },
    });
  await send("end", "OK");
  await vi.advanceTimersByTimeAsync(2_000);
  await send("update", "O");
  expect(session.previousDigest?.headline).toBe("O");
  await send("end", "OK");
  await send("end", "OK");
  expect(session.previousDigest?.headline).toBe("OK");
  expect(publish).toHaveBeenCalledTimes(3);
  expect(persist).toHaveBeenCalledTimes(2);
});
