import { expect, it } from "vitest";
import { readSessionActorStorageResult } from "./session-actor-storage-result.js";
import {
  SessionEntryLifecycleUpsertConflictError,
  SqliteSessionMutationConflictError,
  SqliteTranscriptMutationConflictError,
  isSqliteTranscriptMutationConflict,
} from "./session-mutation-conflict-error.js";

it.each([
  [
    new SqliteTranscriptMutationConflictError("session"),
    "Transcript changed while preparing rewrite for session",
  ],
  [
    new SqliteSessionMutationConflictError("update"),
    "Session state changed while preparing update",
  ],
  [
    new SessionEntryLifecycleUpsertConflictError("key"),
    "Session entry changed before lifecycle upsert for key",
  ],
])("keeps %s engine-neutral through the actor worker boundary", (error, message) => {
  expect(error.message).toBe(message);
  let restored: unknown;
  try {
    readSessionActorStorageResult({
      kind: "rolled-back",
      error: {
        name: error.name,
        message: error.message,
        sessionId: "session",
        operationLabel: "update",
        sessionKey: "key",
      },
    });
  } catch (caught) {
    restored = caught;
  }
  expect(restored).toBeInstanceOf(error.constructor);
  expect(restored).toHaveProperty("message", message);
  expect(isSqliteTranscriptMutationConflict(restored)).toBe(
    error instanceof SqliteTranscriptMutationConflictError,
  );
});
