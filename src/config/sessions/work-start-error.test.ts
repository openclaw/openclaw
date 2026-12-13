import { describe, expect, it } from "vitest";
import { rejectLifecycleInvalidatedWork } from "../../auto-reply/reply/reply-turn-admission-errors.js";
import { CronSessionLifecycleClaimError } from "../../cron/run-authority.js";
import {
  createSessionWorkStartChangedError,
  readSessionWorkStartChangedReason,
  SESSION_WORK_START_CHANGED_ERROR_CODE,
  SessionWorkStartChangedError,
} from "./work-start-error.js";

describe("session work-start changed errors", () => {
  it("keeps the operator-facing message and exposes the cause as a reason", () => {
    const error = createSessionWorkStartChangedError("agent:main:main", "session_replaced");
    expect(error.message).toBe('Session "agent:main:main" changed while starting work. Retry.');
    expect(error.code).toBe(SESSION_WORK_START_CHANGED_ERROR_CODE);
    expect(error.reason).toBe("session_replaced");
  });

  it("carries the reason through a visible reply admission rejection", () => {
    let thrown: unknown;
    try {
      rejectLifecycleInvalidatedWork({
        kind: "visible",
        message: "changed",
        transientSessionChange: true,
        reason: "store_incarnation_changed",
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SessionWorkStartChangedError);
    expect(readSessionWorkStartChangedReason(thrown)).toBe("store_incarnation_changed");
  });

  it("reads the reason from a wrapped cause and ignores an unknown value", () => {
    const wrapped = new Error("outer", {
      cause: createSessionWorkStartChangedError("agent:main:main", "operation_changed"),
    });
    expect(readSessionWorkStartChangedReason(wrapped)).toBe("operation_changed");
    expect(
      readSessionWorkStartChangedReason(Object.assign(new Error("x"), { reason: "rate_limit" })),
    ).toBeUndefined();
  });

  it("labels a cron claim loss only when the rejecting check passes the reason", () => {
    const key = "agent:main:cron:job";
    expect(new CronSessionLifecycleClaimError(key, undefined, "lifecycle_claim_lost").reason).toBe(
      "lifecycle_claim_lost",
    );
    expect(
      new CronSessionLifecycleClaimError(key, "Bound automation session is mismatched.").reason,
    ).toBeUndefined();
  });
});
