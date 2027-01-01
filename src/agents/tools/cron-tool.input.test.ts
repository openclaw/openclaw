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
  await expect(tool.execute("invalid", { ...add, job: malformed })).rejects.toThrow(
    /job\.schedule.*Keep the original payload.*"kind":"at".*position.*planId.*slotId/,
  );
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

it("retries a flat schedule in place without losing the reminder text or planned slot", async () => {
  const tool = createTestCronTool({ requireCreationPlan: true });
  const name = "Parcel";
  const text = "Pick up the parcel";
  const input = { action: "add", position: 1, name, schedule: "tomorrow at 9 am", text };
  await tool.execute("plan", { action: "plan", names: [name, "Bins"] });
  await expect(tool.execute("invalid", { ...input })).rejects.toThrow(
    /top-level schedule and omit job.*reminder text.*"kind":"at"/,
  );
  for (const fields of [input, { ...input, job: "remind" }, { ...input, job: {} }]) {
    expect(tool.prepareArguments?.(fields)).toMatchObject({
      job: { name, schedule: input.schedule, payload: { kind: "systemEvent", text } },
    });
  }
  expect(callGatewayMock).not.toHaveBeenCalled();
  const schedule = { kind: "at", at: "2026-12-05T09:00", tz: "UTC" };
  await tool.execute("retry", { ...input, schedule });
  expect(callGatewayMock).toHaveBeenCalledOnce();
  expect(readGatewayCall()).toMatchObject({
    method: "cron.add",
    params: {
      name,
      schedule: { at: "2026-12-05T09:00:00.000Z" },
      payload: { kind: "systemEvent", text },
    },
  });
});

it("asks for a missing payload while keeping an isolated session target", async () => {
  const tool = createTestCronTool();
  const job = { name: "Parcel", sessionTarget: "isolated", schedule: "tomorrow at 9 am" };
  await expect(tool.execute("invalid", { action: "add", job })).rejects.toThrow(
    /Keep the session target and supply a compatible payload.*"kind":"agentTurn"/,
  );
  expect(callGatewayMock).not.toHaveBeenCalled();
});

it("distinguishes a timezone alone from a usable flat time alias", async () => {
  const tool = createTestCronTool();
  const flat = {
    action: "add",
    name: "Parcel",
    schedule: "tomorrow at 9 am",
    tz: "UTC",
    text: "Pick up the parcel",
  };
  expect(tool.prepareArguments?.(flat)).toMatchObject({ job: { schedule: flat.schedule } });
  await expect(tool.execute("invalid", { ...flat })).rejects.toThrow(/top-level schedule/);
  expect(callGatewayMock).not.toHaveBeenCalled();
  await tool.execute("alias", { ...flat, at: "2026-12-05T09:00" });
  expect(readGatewayCall()).toMatchObject({
    method: "cron.add",
    params: {
      name: flat.name,
      schedule: { kind: "at", at: "2026-12-05T09:00:00.000Z" },
      payload: { text: flat.text },
    },
  });
});

it.each(["data", "job"])("shows how to retry the schedule inside job.%s", async (key) => {
  const tool = createTestCronTool();
  const inner = {
    name: "Parcel",
    schedule: "tomorrow",
    payload: { kind: "systemEvent", text: "Pick up the parcel" },
  };
  await expect(tool.execute("invalid", { action: "add", job: { [key]: inner } })).rejects.toThrow(
    `Move the entire job.${key} object into job before replacing job.schedule`,
  );
  expect(callGatewayMock).not.toHaveBeenCalled();
  await tool.execute("retry", {
    action: "add",
    job: { ...inner, schedule: { kind: "every", everyMs: 60000 } },
  });
  expect(readGatewayCall()).toMatchObject({
    method: "cron.add",
    params: { name: inner.name, payload: inner.payload },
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

it.each([
  ["owner", { sessionKey: "agent:main:main" }],
  ["declarationKey", "daily-report"],
] as const)("rejects create-only %s in an update before any Gateway call", async (field, value) => {
  const tool = createTestCronTool();
  const job = { enabled: false, [field]: value };
  await expect(
    tool.execute("update-create-only", { action: "update", jobId: "saved-job", job }),
  ).rejects.toThrow(`${field} can only be set by action="add"`);
  expect(callGatewayMock).not.toHaveBeenCalled();
});
