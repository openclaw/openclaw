import { describe, expect, it } from "vitest";
import { buildCronToolDescription } from "./cron-tool-description.js";
import { buildCronSelfDescription } from "./cron-tool-presentation.js";

describe("cron tool description — actions are not separate tool ids", () => {
  it("self-scoped active-run description states the in-run actions are actions on this tool", () => {
    const description = buildCronSelfDescription({ activeRun: true, nextCheckEnabled: true });
    // The actions must be framed as actions of the automations tool, not as
    // standalone tool ids, so a model does not dispatch `record_result` as a
    // tool id and fail the run.
    expect(description).toContain("actions on this tool");
    expect(description).toContain('"action":"..."');
    expect(description).toContain("record_result");
  });

  it("self-scoped non-active description does not need the action clarification", () => {
    const description = buildCronSelfDescription({ activeRun: false, nextCheckEnabled: false });
    // The in-run actions only exist in the active-run branch; the inspection
    // branch already lists `Actions:` explicitly.
    expect(description).toContain("Actions:");
  });

  it("management description marks the in-run actions as actions on this tool", () => {
    const description = buildCronToolDescription({
      triggersEnabled: true,
      callerScoped: false,
      selfRemoveOnly: false,
      activeRun: true,
      nextCheckEnabled: true,
    });
    expect(description).toContain("actions on this tool");
    expect(description).toContain('"action":"..."');
    // The named in-run actions are still present.
    expect(description).toContain("record_result");
    expect(description).toContain("scratch_get");
    expect(description).toContain("next_check");
  });
});
