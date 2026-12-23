import { createDeferred } from "../../test/helpers/promise.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { reserveSqliteWorkerInputPreparation } from "../infra/sqlite-worker-store.js";

export function fillSessionReadQueue() {
  const released = createDeferred();
  const holders = Promise.allSettled(
    Array.from({ length: 128 }, () =>
      sessionStoreLane.pool.run(
        async () => {
          await released.promise;
          throw new Error("Synthetic capacity holder released");
        },
        { inputBytes: 1, timeoutMs: 120_000 },
      ),
    ),
  );
  return {
    async release() {
      released.resolve();
      await holders;
    },
  };
}

// Every database shares this writer limit, so one large backlog refuses all of them.
export function fillWriterQueue(alone = true) {
  const held: { release: () => void }[] = [];
  for (let bytes = 128 * 1024 * 1024; bytes >= 1; bytes = Math.floor(bytes / 2)) {
    for (;;) {
      try {
        held.push(reserveSqliteWorkerInputPreparation(bytes, "snapshot"));
      } catch {
        break;
      }
    }
  }
  // Only an otherwise empty queue takes two halves. Another write would give its space back later.
  if (alone && held.length !== 2) {
    held.forEach((reservation) => reservation.release());
    throw new Error("SETUP: another write still holds space in the writer queue");
  }
  const release = () => held.splice(0).forEach((reservation) => reservation.release());
  return { release, [Symbol.dispose]: release };
}
