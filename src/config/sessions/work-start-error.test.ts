import { describe, expect, it } from "vitest";
import { CronSessionLifecycleClaimError } from "../../cron/run-authority.js";
import { rejectLifecycleInvalidatedWork } from "../../auto-reply/reply/reply-turn-admission-errors.js";
import {
  createSessionWorkStartChangedError,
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
    expect((thrown as SessionWorkStartChangedError).reason).toBe("store_incarnation_changed");
  });

  it("tags a cron lifecycle claim loss", () => {
    expect(new CronSessionLifecycleClaimError("agent:main:cron:job").reason).toBe(
      "lifecycle_claim_lost",
    );
  });
});
