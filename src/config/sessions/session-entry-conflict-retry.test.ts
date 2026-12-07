import { describe, expect, it, vi } from "vitest";
import {
  isSqliteSessionMutationConflictError,
  runWithSessionEntryConflictRetry,
} from "./session-entry-conflict-retry.js";
import { SqliteSessionMutationConflictError } from "./session-mutation-conflict-error.js";

const conflict = () => new SqliteSessionMutationConflictError("session-entry.patch");

describe("runWithSessionEntryConflictRetry", () => {
  it("retries once after a compare-and-swap conflict", async () => {
    const sleep = vi.fn(async () => {});
    const controller = new AbortController();
    const attempt = vi.fn(async () => {
      if (attempt.mock.calls.length === 1) {
        throw conflict();
      }
      return "ok";
    });
    await expect(
      runWithSessionEntryConflictRetry(attempt, { signal: controller.signal, sleep }),
    ).resolves.toBe("ok");
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(250, controller.signal);
  });

  it("propagates the conflict when the retry also loses the race", async () => {
    const sleep = vi.fn(async () => {});
    const attempt = vi.fn(async () => {
      throw conflict();
    });
    await expect(runWithSessionEntryConflictRetry(attempt, { sleep })).rejects.toThrow(
      "SQLite session state changed while preparing session-entry.patch",
    );
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("does not retry unrelated failures", async () => {
    const sleep = vi.fn(async () => {});
    const attempt = vi.fn(async () => {
      throw new Error("prepare failed for an unrelated reason");
    });
    await expect(runWithSessionEntryConflictRetry(attempt, { sleep })).rejects.toThrow(
      "prepare failed for an unrelated reason",
    );
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("does not retry after cancellation", async () => {
    const sleep = vi.fn(async () => {});
    const controller = new AbortController();
    controller.abort();
    const attempt = vi.fn(async () => {
      throw conflict();
    });
    await expect(
      runWithSessionEntryConflictRetry(attempt, { signal: controller.signal, sleep }),
    ).rejects.toThrow(SqliteSessionMutationConflictError);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("matches worker-marshalled conflicts by name when instanceof identity is lost", async () => {
    const marshalled = new Error(
      "SQLite session state changed while preparing session-entry.patch",
    );
    marshalled.name = "SqliteSessionMutationConflictError";
    expect(isSqliteSessionMutationConflictError(marshalled)).toBe(true);
    const sleep = vi.fn(async () => {});
    const attempt = vi.fn(async () => {
      if (attempt.mock.calls.length === 1) {
        throw marshalled;
      }
      return "ok";
    });
    await expect(runWithSessionEntryConflictRetry(attempt, { sleep })).resolves.toBe("ok");
    expect(attempt).toHaveBeenCalledTimes(2);
  });
});
