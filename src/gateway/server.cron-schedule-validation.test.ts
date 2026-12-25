import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, test } from "vitest";
import { loadCronJobsStore } from "../cron/store.js";
import {
  expectCronJobIdFromResponse,
  expectCronRows,
} from "./server.cron.assertions.test-support.js";
import { installGatewayTestHooks, rpcReq, startConnectedServerWithClient } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

test("validates and resolves one-time schedules before changing saved jobs", async () => {
  const { ws, server, envSnapshot } = await startConnectedServerWithClient();
  const request = (method: string, params: Record<string, unknown>) => rpcReq(ws, method, params);
  try {
    const job = {
      name: "one-time schedule",
      agentId: "main",
      schedule: { kind: "every", everyMs: 60_000 },
      payload: { kind: "systemEvent", text: "synthetic schedule fixture" },
    };
    const id = expectCronJobIdFromResponse(await request("cron.add", job));
    const original = await request("cron.get", { id });
    expect(original.ok).toBe(true);
    const schedule = { kind: "at", at: "synthetic-unreadable-time" };
    const add = await request("cron.add", { ...job, schedule });
    const update = await request("cron.update", { id, patch: { schedule } });

    expect(expectCronRows(await request("cron.list", {}), "jobs").map((row) => row.id)).toEqual([
      id,
    ]);
    expect((await request("cron.get", { id })).payload).toEqual(original.payload);

    const message =
      /^OpenClaw couldn’t read the scheduled time\. Enter a future date and time, such as (\S+)\.$/;
    for (const response of [add, update]) {
      expect(response).toMatchObject({
        ok: false,
        error: { code: "INVALID_REQUEST", message: expect.stringMatching(message) },
      });
    }

    const at = expectDefined(add.error?.message?.match(message)?.[1], "future date example");
    const corrected = { kind: "at", at };
    const addedId = expectCronJobIdFromResponse(
      await request("cron.add", { ...job, schedule: corrected }),
    );
    expect(await request("cron.update", { id, patch: { schedule: corrected } })).toMatchObject({
      ok: true,
    });
    for (const jobId of [addedId, id]) {
      expect(await request("cron.get", { id: jobId })).toMatchObject({
        ok: true,
        payload: { schedule: corrected },
      });
    }

    await expectZonedSchedules(request);
  } finally {
    ws.close();
    await server.close();
    envSnapshot.restore();
  }
});

async function expectZonedSchedules(
  request: (method: string, params: Record<string, unknown>) => ReturnType<typeof rpcReq>,
) {
  const year = new Date().getUTCFullYear() + 1;
  const job = {
    name: "local reminder",
    agentId: "main",
    payload: { kind: "systemEvent", text: "reminder" },
  };
  const created = await request("cron.add", {
    ...job,
    schedule: { kind: "at", at: `${year}-01-15T09:00`, tz: "Asia/Shanghai" },
  });
  const id = expectCronJobIdFromResponse(created);
  const expectScheduled = async (response: typeof created, at: string) => {
    const nextRunAtMs = Date.parse(at);
    const schedule = { kind: "at", at };
    for (const view of [response, await request("cron.get", { id })]) {
      expect(view).toMatchObject({ ok: true, payload: { id, schedule, nextRunAtMs } });
      expect(view.payload).not.toHaveProperty("schedule.tz");
    }
    const saved = (await loadCronJobsStore()).jobs.find((row) => row.id === id);
    expect(saved?.schedule).toEqual(schedule);
    expect(saved?.state.nextRunAtMs).toBe(nextRunAtMs);
  };
  await expectScheduled(created, `${year}-01-15T01:00:00.000Z`);

  const updated = await request("cron.update", {
    id,
    patch: { schedule: { kind: "at", at: `${year}-07-15T09:00`, tz: "America/New_York" } },
  });
  await expectScheduled(updated, `${year}-07-15T13:00:00.000Z`);

  const savedIds = async () =>
    expectCronRows(await request("cron.list", { includeDisabled: true }), "jobs").map(
      (row) => row.id,
    );
  const before = await savedIds();
  for (const [at, tz, message] of [
    [`${year}-01-15T09:00`, "Asia/Nowhere", /IANA timezone/],
    ["2030-03-10T02:30", "America/New_York", /DST/],
  ] as const) {
    const schedule = { kind: "at", at, tz };
    for (const response of [
      await request("cron.add", { ...job, schedule }),
      await request("cron.update", { id, patch: { schedule } }),
    ]) {
      expect(response).toMatchObject({
        ok: false,
        error: { code: "INVALID_REQUEST", message: expect.stringMatching(message) },
      });
    }
  }
  expect((await request("cron.get", { id })).payload).toMatchObject({
    schedule: { kind: "at", at: `${year}-07-15T13:00:00.000Z` },
  });
  const after = await savedIds();
  expect(after).toHaveLength(before.length);
  expect(new Set(after)).toEqual(new Set(before));
}
