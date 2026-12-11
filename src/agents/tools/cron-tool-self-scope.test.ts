import { describe, expect, it } from "vitest";
import {
  CRON_SELF_SCOPE_ALWAYS_ALLOWED,
  CRON_SELF_SCOPE_INVOCATION_ACTIONS,
  CRON_SELF_SCOPE_OWN_JOB_ACTIONS,
  formatCronSelfScopeError,
} from "./cron-tool-self-scope.js";

describe("cron self-scope refusal message", () => {
  it("names every still-allowed action from the same lists the guard uses", () => {
    const message = formatCronSelfScopeError(true);
    expect(message).toContain("Automations tool is restricted to the current automation.");
    for (const action of [
      ...CRON_SELF_SCOPE_ALWAYS_ALLOWED,
      ...CRON_SELF_SCOPE_INVOCATION_ACTIONS,
      ...CRON_SELF_SCOPE_OWN_JOB_ACTIONS,
    ]) {
      expect(message).toContain(action);
    }
  });

  it("keeps next_check discoverable for a run that can use it", () => {
    expect(formatCronSelfScopeError(true)).toContain("next_check");
  });

  it("does not advertise next_check to a run without pacing", () => {
    const message = formatCronSelfScopeError(false);
    expect(message).not.toContain("next_check,");
    expect(message).not.toContain(", next_check");
    expect(message).toContain(
      "next_check requires pacing or a one-shot session continuation, so it is not available to this run.",
    );
    for (const action of [
      ...CRON_SELF_SCOPE_ALWAYS_ALLOWED,
      ...CRON_SELF_SCOPE_OWN_JOB_ACTIONS,
      "scratch_get",
      "scratch_set",
      "record_result",
    ]) {
      expect(message).toContain(action);
    }
  });
});
