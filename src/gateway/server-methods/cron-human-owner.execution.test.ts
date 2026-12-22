import { expect, it } from "vitest";
import type { CronJob } from "../../cron/types.js";
import { assertHumanCronExecutionAccess } from "./cron-human-owner.js";
import type { GatewayClient } from "./types.js";
const owner = (scope: string) =>
  ({
    connect: { scopes: [scope] },
    authenticatedUserProfile: { profileId: "owner" },
  }) as GatewayClient;
const job: CronJob = {
  id: "fixture",
  name: "fixture",
  enabled: true,
  createdAtMs: 1,
  updatedAtMs: 1,
  schedule: { kind: "every", everyMs: 60000 },
  payload: { kind: "command", argv: ["fixture"] },
  sessionTarget: "main",
  wakeMode: "now",
  state: {},
};
it.each(["operator.write", "operator.cron"])("keeps %s passive on host commands", (scope) => {
  const client = owner(scope);
  const check = (patch?: Parameters<typeof assertHumanCronExecutionAccess>[2]) =>
    assertHumanCronExecutionAccess(client, job, patch);
  expect(() => check()).toThrow("operator.admin");
  expect(() => check({ enabled: true })).toThrow("operator.admin");
  expect(() => check({ payload: job.payload })).toThrow("operator.admin");
  check({ enabled: false });
  check({ description: "paused" });
  const ordinary: CronJob = { ...job, payload: { kind: "systemEvent", text: "reminder" } };
  assertHumanCronExecutionAccess(client, ordinary);
  const stream: CronJob = { ...ordinary, schedule: { kind: "stream", command: ["fixture"] } };
  expect(() => assertHumanCronExecutionAccess(client, stream)).toThrow("operator.admin");
  assertHumanCronExecutionAccess(client, { ...stream, streamExecutionHost: "sandbox" });
  assertHumanCronExecutionAccess(owner("operator.admin"), job);
});
