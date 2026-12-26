import { expect, it } from "vitest";
import { SqliteSessionMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { unexpectedPatchError } from "./sessions-patch-errors.js";

it("answers a patch refused by a full worker queue retryably, not as unexpected", () => {
  const error = unexpectedPatchError(
    "agent:main:main",
    new WorkerTaskError("worker task capacity reached [task=t pool]", "overloaded"),
  );
  expect(error).toMatchObject({
    code: "UNAVAILABLE",
    retryable: true,
    details: { method: "sessions.patch" },
  });
  expect(error.message).not.toMatch(/unexpectedly|worker task/);
});

it("tells callers to refresh a conflicting session patch without exposing the operation", () => {
  const conflict = new SqliteSessionMutationConflictError("private operation");
  expect(unexpectedPatchError("agent:main:private", conflict)).toEqual({
    code: "UNAVAILABLE",
    message:
      "Another update changed this session first, so yours was not saved. Refresh the session and retry.",
    retryable: true,
  });
});
