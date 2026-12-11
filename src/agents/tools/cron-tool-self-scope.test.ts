import { describe, expect, it } from "vitest";
import {
  CRON_SELF_SCOPE_ALWAYS_ALLOWED,
  CRON_SELF_SCOPE_INVOCATION_ACTIONS,
  CRON_SELF_SCOPE_OWN_JOB_ACTIONS,
  formatCronSelfScopeError,
} from "./cron-tool-self-scope.js";

describe("cron self-scope refusal message", () => {
  it("names every still-allowed action from the same lists the guard uses", () => {
    const message = formatCronSelfScopeError();
    expect(message).toContain("Automations tool is restricted to the current automation.");
    for (const action of [
      ...CRON_SELF_SCOPE_ALWAYS_ALLOWED,
      ...CRON_SELF_SCOPE_INVOCATION_ACTIONS,
      ...CRON_SELF_SCOPE_OWN_JOB_ACTIONS,
    ]) {
      expect(message).toContain(action);
    }
  });

  it("keeps next_check discoverable so a run can schedule a recheck", () => {
    expect(formatCronSelfScopeError()).toContain("next_check");
  });
});
