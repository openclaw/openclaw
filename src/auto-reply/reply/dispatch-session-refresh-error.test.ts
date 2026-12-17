import { describe, expect, it } from "vitest";
import { createSessionWorkStartChangedError } from "../../config/sessions/work-start-error.js";
import { DispatchSessionRefreshRequiredError } from "./dispatch-session-refresh-error.js";

describe("DispatchSessionRefreshRequiredError", () => {
  it("exposes the work-start change reason and keeps the cause message untouched", () => {
    const cause = createSessionWorkStartChangedError("agent:main:main", "session_replaced");

    const error = new DispatchSessionRefreshRequiredError(cause);

    expect(error.reason).toBe("session_replaced");
    expect(error.message).toBe(cause.message);
    expect(error.cause).toBe(cause);
  });

  it("leaves the reason unset when the cause carries none", () => {
    const cause = createSessionWorkStartChangedError("agent:main:main");

    expect(new DispatchSessionRefreshRequiredError(cause).reason).toBeUndefined();
  });
});
