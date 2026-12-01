import { expect, it } from "vitest";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareSessionColdStorageTargets } from "./session-cold-storage-targets.js";
import {
  createSessionColdStorageFixture,
  maintenanceConfig,
} from "./session-cold-storage.test-support.js";

it("skips an agent database that first use has not created yet", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
    // An absent database captures a path identity; creating it later must not fail this pass.
    expect((await prepareSessionColdStorageTargets(maintenanceConfig(storePath))).stores).toEqual(
      [],
    );
    await createSessionColdStorageFixture(storePath);
    const { stores } = await prepareSessionColdStorageTargets(maintenanceConfig(storePath));
    expect(stores.map(({ ownerStorePath }) => ownerStorePath)).toEqual([storePath]);
  }));
