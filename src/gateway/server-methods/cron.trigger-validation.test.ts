import { expect, it } from "vitest";
import { cronHandlers } from "./cron.js";
import {
  agentTurnCronParams,
  createCronJob,
  createCronTestInvoker,
  expectResponseError,
} from "./cron.validation.test-support.js";
const invokeCron = createCronTestInvoker(cronHandlers, () => ({}));
it.each([
  { trigger: "return {fire:false}" },
  { trigger: 123 },
  { trigger: false },
  { trigger: [] },
  { trigger: { script: "return {fire:false}", once: "invalid" } },
])("rejects invalid authored cron.add fields %j", async (fields) => {
  const { context, respond } = await invokeCron("cron.add", agentTurnCronParams(fields));
  expect(context.cron.add).not.toHaveBeenCalled();
  expectResponseError(respond, { code: "INVALID_REQUEST" });
});
it("rejects the entire cron.update when the trigger is malformed", async () => {
  const script = "return {fire:false}";
  const { context, respond } = await invokeCron(
    "cron.update",
    { id: "cron-1", patch: { name: "renamed", trigger: script } },
    { currentJob: createCronJob({ trigger: { script } }) },
  );
  expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes: "/patch/trigger" });
  expect(context.cron.updateWithPrecondition).not.toHaveBeenCalled();
});
