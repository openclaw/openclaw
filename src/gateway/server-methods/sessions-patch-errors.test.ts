import { expect, it } from "vitest";
import { SqliteSessionMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { unexpectedPatchError } from "./sessions-patch-errors.js";

it("tells callers to refresh a conflicting session patch without exposing the operation", () => {
  const conflict = new SqliteSessionMutationConflictError("private operation");
  expect(unexpectedPatchError("agent:main:private", conflict)).toEqual({
    code: "UNAVAILABLE",
    message:
      "Another update changed this session first, so yours was not saved. Refresh the session and retry.",
    retryable: true,
  });
});
