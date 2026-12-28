import { validateToolArguments } from "@openclaw/llm-core/validation";
import { expect, it } from "vitest";
import {
  callGatewayMock,
  createTestCronTool,
  installCronToolTestFixture,
  readGatewayCall,
} from "./cron-tool.test-support.js";

installCronToolTestFixture();

it.each([
  ["2026-03-08T02:30", "America/New_York", /does not exist/],
  ["2026-11-01T01:30", "America/New_York", /occurs twice/],
  ["2026-12-06T13:00", "Invalid/Timezone", /named time zone/],
] as const)("does not schedule an unresolved local time %s in %s", async (at, tz, error) => {
  const tool = createTestCronTool();
  await expect(
    tool.execute("reminder", {
      action: "add",
      job: {
        name: "Reminder",
        schedule: { kind: "at", at, tz },
        payload: { kind: "systemEvent", text: "Go" },
      },
    }),
  ).rejects.toThrow(error);
  expect(callGatewayMock).not.toHaveBeenCalled();
});

const dottedInputs = ["", "job."].flatMap((prefix) =>
  ["", "'", '"'].flatMap((quote) =>
    [false, true].flatMap((explicitKinds) => {
      const fields: Array<[string, string | number]> = [
        ["schedule.everyMs", 60_000],
        ["payload.text", "Stretch"],
      ];
      if (explicitKinds) {
        fields.push(["schedule.kind", "every"], ["payload.kind", "systemEvent"]);
      }
      return [fields, fields.toReversed()].map((ordered) =>
        Object.fromEntries(ordered.map(([key, value]) => [quote + prefix + key + quote, value])),
      );
    }),
  ),
);

it.each([
  { everyMs: 60_000, text: "Stretch" },
  { every: 60_000, text: "Stretch" },
  ...dottedInputs,
])("recovers a malformed job wrapper before validating flat fields %j", async (fields) => {
  const tool = createTestCronTool();
  const input = { action: "add", job: "remind", name: "Break", ...fields };
  const original = structuredClone(input);
  const args = tool.prepareArguments?.(input) ?? input;
  const validated = validateToolArguments(tool, {
    type: "toolCall",
    id: "malformed-wrapper",
    name: "automations",
    arguments: args as Record<string, unknown>,
  });
  await tool.execute("malformed-wrapper", validated);
  expect(callGatewayMock).toHaveBeenCalledOnce();
  expect(readGatewayCall()).toEqual({
    method: "cron.add",
    params: {
      name: "Break",
      schedule: { kind: "every", everyMs: 60_000 },
      payload: { kind: "systemEvent", text: "Stretch" },
      wakeMode: "now",
      enabled: true,
      sessionTarget: "main",
    },
  });
  expect(input).toEqual(original);
});

it("shows the nested reminder fields and leaves the planned slot available for a corrected add", async () => {
  const tool = createTestCronTool({ requireCreationPlan: true });
  const name = "Parcel";
  const text = "Pick up the parcel";
  await tool.execute("plan", { action: "plan", names: [name, "Bins"] });
  const add = { action: "add", position: 1 };
  const malformed = { name, schedule: "tomorrow at 9 am", text };
  const hint =
    /"schedule":\{"kind":"at".*"tz":.*"payload":\{"kind":"systemEvent".*position.*planId.*slotId/;
  for (const input of [{ name }, { job: {} }, { job: { name, schedule: malformed.schedule } }]) {
    await expect(tool.execute("invalid", { ...add, ...input })).rejects.toThrow(hint);
  }
  for (const input of [malformed, { job: malformed }]) {
    await expect(tool.execute("invalid", { ...add, ...input })).rejects.toThrow(
      /job\.schedule.*keep the original payload.*"kind":"at".*position.*planId.*slotId/,
    );
  }
  for (const job of [malformed, JSON.stringify(malformed)]) {
    expect(tool.prepareArguments?.({ ...add, job })).toEqual({ ...add, job: malformed });
  }
  expect(callGatewayMock).not.toHaveBeenCalled();

  const payload = { kind: "systemEvent", text };
  const schedule = { kind: "at", at: "2026-12-05T09:00", tz: "UTC" };
  await tool.execute("retry", { ...add, job: { name, schedule, payload } });
  expect(callGatewayMock).toHaveBeenCalledOnce();
  expect(readGatewayCall()).toMatchObject({
    method: "cron.add",
    params: { name, schedule: { kind: "at", at: "2026-12-05T09:00:00.000Z" }, payload },
  });
});

it("keeps valid nested wrappers authoritative and rejects unusable recovery", () => {
  const tool = createTestCronTool();
  const nested = { schedule: { everyMs: 60_000 }, payload: { text: "Nested" } };
  for (const job of [nested, JSON.stringify(nested)]) {
    const input = { action: "add", job, text: "Flat" };
    const args = tool.prepareArguments?.(input) ?? input;
    expect(
      validateToolArguments(tool, {
        type: "toolCall",
        id: "nested",
        name: "automations",
        arguments: args as Record<string, unknown>,
      }),
    ).toMatchObject({ job: nested });
  }
  expect(() => tool.prepareArguments?.({ action: "add", job: "remind", name: "Empty" })).toThrow(
    "job required: provide an object or usable flat job fields",
  );
  expect(callGatewayMock).not.toHaveBeenCalled();
});

it("still rejects an empty recovered update before any Gateway call", async () => {
  const tool = createTestCronTool();
  const input = { action: "update", jobId: "saved-job", job: "remind", fallbacks: [123] };
  const args = tool.prepareArguments?.(input) ?? input;
  const validated = validateToolArguments(tool, {
    type: "toolCall",
    id: "empty-update",
    name: "automations",
    arguments: args as Record<string, unknown>,
  });
  await expect(tool.execute("empty-update", validated)).rejects.toThrow("job required");
  expect(callGatewayMock).not.toHaveBeenCalled();
});

it("recovers a malformed wrapper for a partial update", async () => {
  const tool = createTestCronTool();
  const input = { action: "update", jobId: "saved-job", job: "change", enabled: false };
  const args = tool.prepareArguments?.(input) ?? input;
  const validated = validateToolArguments(tool, {
    type: "toolCall",
    id: "update",
    name: "automations",
    arguments: args as Record<string, unknown>,
  });
  await tool.execute("update", validated);
  expect(callGatewayMock).toHaveBeenCalledWith(
    { method: "cron.update", params: { id: "saved-job", patch: { enabled: false } } },
    expect.anything(),
  );
});
