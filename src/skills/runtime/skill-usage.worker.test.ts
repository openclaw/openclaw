import { expect, it, vi } from "vitest";
import { holdForeignWriter } from "../../infra/sqlite-worker-shared-state-admission.test-support.js";
import * as state from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { useStateDatabaseTempDirs } from "../../test-utils/state-database-temp-dirs.js";
import { skillUsageOperations } from "./skill-usage.worker.js";

const tempDirs = useStateDatabaseTempDirs();
const event = {
  skillFile: "example/SKILL.md",
  skillKey: "example",
  skillName: "example",
  skillSource: "workspace",
  ts: 123,
};

function setup() {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("skill-usage-") };
  const database = state.openOpenClawStateDatabase({ env });
  const context = {
    open: () => database,
    stateOptions: () => ({ env, path: database.path }),
  };
  return {
    env,
    record: () => skillUsageOperations["skills.usage.record"](event, context),
    read: () =>
      skillUsageOperations["skills.usage.read"]({ skillFiles: [event.skillFile] }, context),
  };
}

it("counts the skill once when a competing writer releases after a busy BEGIN", () => {
  const { env, record, read } = setup();
  const write = state.runOpenClawStateWriteTransaction;
  const blocker = holdForeignWriter(captureOpenClawStateWorkerContext({ env }));
  try {
    const attempts = vi
      .spyOn(state, "runOpenClawStateWriteTransaction")
      .mockImplementationOnce((operation, options) => {
        try {
          return write(operation, options, { busyTimeoutMs: 0 });
        } finally {
          blocker.release();
        }
      });
    record();
    expect(attempts.mock.calls.map((call) => call[2]?.busyTimeoutMs)).toEqual([undefined, 250]);
    expect(read()).toEqual([{ skillFile: event.skillFile, useCount: 1, lastUsedAtMs: event.ts }]);
  } finally {
    blocker.close();
  }
});

it("does not count the skill again if the transaction reports busy after committing", () => {
  const { record, read } = setup();
  const write = state.runOpenClawStateWriteTransaction;
  const busy = Object.assign(new Error("ambiguous commit"), { errcode: 5 });
  const attempts = vi
    .spyOn(state, "runOpenClawStateWriteTransaction")
    .mockImplementationOnce((...args) => {
      write(...args);
      throw busy;
    });
  expect(record).toThrow(busy);
  expect(attempts).toHaveBeenCalledTimes(1);
  expect(read()[0]?.useCount).toBe(1);
});
