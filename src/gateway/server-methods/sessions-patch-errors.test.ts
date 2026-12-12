import { expect, it } from "vitest";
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
