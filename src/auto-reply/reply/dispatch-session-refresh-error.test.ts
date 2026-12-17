import { describe, expect, it } from "vitest";
import { createSessionWorkStartChangedError } from "../../config/sessions/work-start-error.js";
import { DispatchSessionRefreshRequiredError } from "./dispatch-session-refresh-error.js";

describe("DispatchSessionRefreshRequiredError", () => {
  it("puts the work-start change reason in the message operators see", () => {
    const cause = createSessionWorkStartChangedError("agent:main:main", "session_replaced");

    const error = new DispatchSessionRefreshRequiredError(cause);

    expect(error.message).toBe(`${cause.message} (reason=session_replaced)`);
    expect(error.cause).toBe(cause);
  });

  it("keeps the cause message when the cause carries no reason", () => {
    const cause = createSessionWorkStartChangedError("agent:main:main");

    expect(new DispatchSessionRefreshRequiredError(cause).message).toBe(cause.message);
  });
});
