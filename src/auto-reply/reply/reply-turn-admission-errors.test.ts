import { describe, expect, it } from "vitest";
import {
  QueuedFollowupLifecycleInvalidatedError,
  rejectLifecycleInvalidatedWork,
} from "./reply-turn-admission-errors.js";

describe("rejectLifecycleInvalidatedWork", () => {
  it("rejects a queued follow-up without a failure cause", () => {
    let thrown: unknown;
    try {
      rejectLifecycleInvalidatedWork({
        kind: "queued_followup",
        message: "changed while starting work",
        transientSessionChange: true,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(QueuedFollowupLifecycleInvalidatedError);
    expect(thrown).toMatchObject({ cause: undefined });
  });

  it("leaves the cause empty when a queued follow-up carries no error", () => {
    expect(() =>
      rejectLifecycleInvalidatedWork({ kind: "queued_followup", message: "invalidated" }),
    ).toThrow(expect.objectContaining({ cause: undefined }));
  });

  it("keeps the change reason on a visible turn rejection", () => {
    expect(() =>
      rejectLifecycleInvalidatedWork({
        kind: "visible",
        message: "changed while starting work",
        transientSessionChange: true,
        reason: "operation_changed",
      }),
    ).toThrow(expect.objectContaining({ reason: "operation_changed" }));
  });
});
