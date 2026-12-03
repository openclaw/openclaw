import { afterEach, expect, it, vi } from "vitest";
import { maintenanceFixture } from "../config/sessions/session-accessor.sqlite-maintenance.test-support.js";
import * as admission from "../infra/sqlite-worker-operation-admission.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { createAgentDatabaseMaintenanceOwner } from "./openclaw-agent-execution-maintenance.js";

afterEach(() => vi.restoreAllMocks());

it("ignores a previous pass's cleanup after the next preparation was installed", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const fixture = maintenanceFixture(state);
    const active = fixture.seed("agent:main:maintenance-cleanup-active", "active");
    fixture.seed("agent:main:maintenance-cleanup-stale-first", "stale-first", 1);
    const plan = fixture.plan(active.sessionKey);
    // The commit receipt belongs to the worker admission scope; this test owns the slot lifecycle.
    vi.spyOn(admission, "deferSqliteWorkerCommitReceipt").mockImplementation(() => {});
    const owner = createAgentDatabaseMaintenanceOwner({
      databaseOptions: plan.databaseOptions,
      openWriter: () => openOpenClawAgentDatabase(plan.databaseOptions),
      admit: () => {},
    });
    await owner.prepare();
    const protection = {
      activeSessionKeys: [active.sessionKey],
      preservation: plan.input.preservation,
    };
    const prepareInput = { input: plan.input };
    expect(owner.operations["session.maintenance.prepare"](prepareInput)).toBeUndefined();
    const firstMetadata = { kind: "maintenance-plan" as const, protection };
    expect(owner.operations["session.maintenance.metadata"](firstMetadata).kind).toBe("committed");
    fixture.seed("agent:main:maintenance-cleanup-stale-second", "stale-second", 1);
    expect(owner.operations["session.maintenance.prepare"](prepareInput)).toBeUndefined();
    expect(owner.getPreparationReleases()).toHaveLength(1);
    // The first pass settles late, after the second preparation was installed.
    owner.cleanup(firstMetadata);
    const secondMetadata = { kind: "maintenance-plan" as const, protection };
    expect(owner.operations["session.maintenance.metadata"](secondMetadata).kind).toBe("committed");
    owner.cleanup(secondMetadata);
    expect(owner.getPreparationReleases()).toHaveLength(0);
  });
});
