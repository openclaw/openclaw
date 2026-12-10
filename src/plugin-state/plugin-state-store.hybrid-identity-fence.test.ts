import { expect } from "vitest";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { stateTest } from "./plugin-state-fixtures.test-support.js";
import { prepareCorePluginStateReplacement } from "./plugin-state-store.js";

const it = stateTest("plugin-state-hybrid-identity-fence");
const entries = (value: string) => new Map([["current", value]]);

it("rejects other owners and physical namespaces before changing rows or the reader floor", async ({
  state: _state,
}) => {
  const options = [
    { ownerId: "core:other-owner", namespace: "claw", retention: "retained" },
    { ownerId: "core:openclaw-id", namespace: "other", retention: "retained" },
    { ownerId: "core:openclaw-id", namespace: "claw", maxEntries: 10 },
  ] as const;
  const floor = () => {
    const { db } = openOpenClawStateDatabase();
    return withEngineStoreAdmission(() =>
      db
        .prepare(
          "SELECT value_json, min_reader FROM config_machine_state WHERE state_key = 'state.schema.contentVersion'",
        )
        .get(),
    );
  };

  for (const option of options) {
    const owner = prepareCorePluginStateReplacement<string>(option);
    await owner.replace(entries("before"));
    const before = await owner.entries();
    expect(floor()).toMatchObject({ value_json: "43", min_reader: 42 });

    const fenced = prepareCorePluginStateReplacement<string>({
      ...option,
      hybridIdentityReaderFence: true,
    });
    await expect(fenced.replace(entries("forbidden"))).rejects.toMatchObject({
      message: "Failed to replace plugin state namespace.",
      cause: { message: "hybrid identity reader fence requires the OpenClaw ID SQLite owner" },
    });
    expect(await owner.entries()).toEqual(before);
    expect(floor()).toMatchObject({ value_json: "43", min_reader: 42 });
    await closeOpenClawStateDatabaseAsync();
    expect(await prepareCorePluginStateReplacement<string>(option).entries()).toEqual(before);
    expect(floor()).toMatchObject({ value_json: "43", min_reader: 42 });
  }
});
