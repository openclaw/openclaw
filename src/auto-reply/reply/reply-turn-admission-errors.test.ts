import { describe, expect, it } from "vitest";
import {
  QueuedFollowupLifecycleInvalidatedError,
  rejectLifecycleInvalidatedWork,
} from "./reply-turn-admission-errors.js";

describe("rejectLifecycleInvalidatedWork", () => {
  it("keeps the change reason on a rejected queued follow-up", () => {
    let thrown: unknown;
    try {
      rejectLifecycleInvalidatedWork({
        kind: "queued_followup",
        message: "changed while starting work",
        transientSessionChange: true,
        reason: "session_replaced",
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(QueuedFollowupLifecycleInvalidatedError);
    expect((thrown as Error).cause).toMatchObject({ reason: "session_replaced" });
  });

  it("leaves the cause empty when a queued follow-up carries neither error nor reason", () => {
    expect(() =>
      rejectLifecycleInvalidatedWork({ kind: "queued_followup", message: "invalidated" }),
    ).toThrow(expect.objectContaining({ cause: undefined }));
  });
});
