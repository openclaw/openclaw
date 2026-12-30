import { expect, test } from "vitest";
import {
  createSqliteReadOnlyWorkerScope,
  readOnlyWorkerScope,
} from "../infra/sqlite-readonly-worker-context.js";
import { PreparedModelRuntimePublicationQueue } from "./prepared-model-runtime.publication-queue.js";

test("queued model publication does not inherit the caller's temporary SQLite readers", async () => {
  const queue = new PreparedModelRuntimePublicationQueue();
  const readers = createSqliteReadOnlyWorkerScope();
  const unblock = Promise.withResolvers<void>();
  const first = queue.enqueue(() => unblock.promise);
  const publication = readers.run(() => {
    const callerScope = readOnlyWorkerScope.getStore();
    expect(callerScope).toBeDefined();
    const work = queue.enqueue(async () => {
      expect(readOnlyWorkerScope.getStore()).toBeUndefined();
    });
    expect(readOnlyWorkerScope.getStore()).toBe(callerScope);
    return work;
  });
  try {
    await readers.close();
  } finally {
    unblock.resolve();
    await Promise.all([first, publication, queue.settle()]);
  }
});
