import { expect, it, vi } from "vitest";
import { createCronJob } from "../../test-helpers/cron.ts";
import { createStateWithRequest } from "./cron.test-support.ts";
import * as cron from "./index.ts";

const task = { kind: "agentTurn", message: "Saved prompt" } as const;
const delivery = { mode: "announce", channel: "telegram", to: "first" } as const;
const failureAlert = { mode: "announce", channel: "telegram", to: "alerts" } as const;

it.each([
  {
    title: "a prompt next to another task setting",
    mine: { payloadText: "My prompt" },
    theirs: { payload: { ...task, lightContext: true } },
    merged: { payloadText: "My prompt", payloadLightContext: true },
  },
  {
    title: "a delivery option next to a new recipient",
    mine: { deliveryBestEffort: true },
    theirs: { delivery: { ...delivery, to: "second" } },
    merged: { deliveryBestEffort: true, deliveryTo: "second" },
  },
  {
    title: "a delivery option next to another kind of delivery",
    mine: { deliveryBestEffort: true },
    theirs: { delivery: { mode: "webhook", to: "https://example.test/second" } },
    merged: {
      deliveryBestEffort: true,
      deliveryMode: "webhook",
      deliveryTo: "https://example.test/second",
    },
  },
  {
    title: "a timeout that the other task type doesn't have",
    mine: { timeoutSeconds: "90" },
    theirs: {
      payload: { kind: "systemEvent", text: "Their event" },
      sessionTarget: "main",
    },
    merged: {
      timeoutSeconds: "90",
      payloadKind: "agentTurn",
      payloadText: "Saved prompt",
      sessionTarget: "isolated",
    },
  },
  {
    title: "a direct message rule next to a new recipient",
    mine: { deliveryDirectPolicy: "block" },
    theirs: { delivery: { ...delivery, to: "second" } },
    merged: { deliveryDirectPolicy: "block", deliveryTo: "second" },
  },
  {
    title: "a token budget that the other chat can't have",
    mine: { tokenBudget: "5000" },
    theirs: { sessionTarget: "main" },
    merged: { tokenBudget: "5000", sessionTarget: "isolated" },
  },
  {
    title: "a start time next to a new end time",
    mine: { activeHoursStart: "08:00" },
    theirs: { activeHours: { start: "09:00", end: "18:00" } },
    merged: { activeHoursStart: "08:00", activeHoursEnd: "18:00" },
  },
  {
    title: "a new time next to a new time zone",
    mine: { cronExpr: "0 8 * * *" },
    theirs: { schedule: { kind: "cron", expr: "0 7 * * *", tz: "Asia/Tokyo" } },
    merged: { cronExpr: "0 8 * * *", cronTz: "Asia/Tokyo" },
  },
  {
    title: "an exact start next to a new time",
    mine: { scheduleExact: true },
    theirs: { schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" } },
    merged: { scheduleExact: true, cronExpr: "0 8 * * *" },
  },
  {
    title: "a start time when the other person removed the hours",
    mine: { activeHoursStart: "08:00" },
    theirs: { activeHours: undefined },
    merged: { activeHoursEnabled: true, activeHoursStart: "08:00", activeHoursEnd: "17:00" },
  },
  {
    title: "a recipient that the other task type can't have",
    mine: { deliveryTo: "mine" },
    theirs: {
      payload: { kind: "systemEvent", text: "Their event" },
      sessionTarget: "main",
      delivery: undefined,
    },
    merged: { deliveryMode: "announce", deliveryTo: "mine", payloadKind: "agentTurn" },
  },
  {
    title: "a run-once choice next to a new script",
    mine: { triggerOnce: true },
    theirs: { trigger: { script: "return theirs;" } },
    merged: { triggerOnce: true, triggerScript: "return theirs;" },
  },
  {
    title: "a prompt next to another kind of schedule and a new recipient",
    mine: { payloadText: "My prompt" },
    theirs: {
      schedule: { kind: "every", everyMs: 7_200_000 },
      delivery: { ...delivery, to: "second" },
    },
    merged: {
      payloadText: "My prompt",
      scheduleKind: "every",
      everyAmount: "2",
      deliveryTo: "second",
    },
  },
  {
    title: "a start time of a command when the other person removed the hours",
    saved: { payload: { kind: "command", argv: Array.of("echo", "hi") } },
    mine: { activeHoursStart: "08:00" },
    theirs: { activeHours: undefined },
    merged: { activeHoursEnabled: true, activeHoursStart: "08:00", activeHoursEnd: "17:00" },
  },
  {
    title: "a delivery option next to a new recipient and another session",
    mine: { deliveryBestEffort: true },
    theirs: { sessionTarget: "main", delivery: { ...delivery, to: "second" } },
    merged: { deliveryBestEffort: true, deliveryTo: "second", sessionTarget: "main" },
  },
  {
    title: "a new recipient next to another kind of task",
    mine: { deliveryTo: "mine" },
    theirs: { payload: { kind: "script", script: "return {};" } },
    merged: { deliveryTo: "mine", payloadKind: "script" },
  },
  {
    title: "another agent without the topic someone else added",
    mine: { agentId: "other" },
    theirs: { delivery: { ...delivery, threadId: "77" } },
    merged: { agentId: "other", deliveryThreadId: undefined },
  },
  {
    title: "another agent when someone else turned delivery off",
    saved: { delivery: { ...delivery, threadId: "77" } },
    mine: { agentId: "other", deliveryThreadId: undefined },
    theirs: { delivery: { mode: "none" } },
    merged: { agentId: "other", deliveryMode: "none", deliveryThreadId: undefined },
  },
  {
    title: "a new alert recipient next to a new chat without the old topic",
    saved: {
      delivery: { ...delivery, threadId: "77" },
      failureAlert: { ...failureAlert, threadId: "12" },
    },
    mine: { failureAlertTo: "mine", failureAlertThreadId: undefined },
    theirs: { delivery: { ...delivery, to: "second" } },
    merged: {
      failureAlertTo: "mine",
      failureAlertThreadId: undefined,
      deliveryTo: "second",
      deliveryThreadId: undefined,
    },
  },
  {
    title: "a new chat next to a new alert recipient without the old topic",
    saved: {
      delivery: { ...delivery, threadId: "77" },
      failureAlert: { ...failureAlert, threadId: "12" },
    },
    mine: { deliveryTo: "mine", deliveryThreadId: undefined },
    theirs: { failureAlert: { ...failureAlert, to: "second" } },
    merged: {
      deliveryTo: "mine",
      deliveryThreadId: undefined,
      failureAlertTo: "second",
      failureAlertThreadId: undefined,
    },
  },
  {
    title: "another session next to new recipients without the old topics",
    saved: {
      delivery: { ...delivery, threadId: "77" },
      failureAlert: { ...failureAlert, threadId: "12" },
    },
    mine: { sessionKey: "agent:main:mine" },
    theirs: {
      delivery: { ...delivery, to: "second" },
      failureAlert: { ...failureAlert, to: "second" },
    },
    merged: {
      sessionKey: "agent:main:mine",
      deliveryTo: "second",
      deliveryThreadId: undefined,
      failureAlertTo: "second",
      failureAlertThreadId: undefined,
    },
  },
  {
    title: "a prompt next to a system event with a new webhook",
    saved: { delivery: { mode: "webhook", to: "https://example.test/old" } },
    mine: { payloadText: "My prompt" },
    theirs: {
      payload: { kind: "systemEvent", text: "Their event" },
      sessionTarget: "main",
      delivery: { mode: "webhook", to: "https://example.test/new" },
    },
    merged: {
      payloadText: "My prompt",
      payloadKind: "agentTurn",
      deliveryMode: "webhook",
      deliveryTo: "https://example.test/new",
    },
  },
  {
    title: "a new webhook next to a system event",
    saved: { delivery: { mode: "webhook", to: "https://example.test/old" } },
    mine: { deliveryTo: "https://example.test/mine" },
    theirs: { payload: { kind: "systemEvent", text: "Their event" }, sessionTarget: "main" },
    merged: {
      payloadText: "Their event",
      payloadKind: "systemEvent",
      sessionTarget: "main",
      deliveryMode: "webhook",
      deliveryTo: "https://example.test/mine",
    },
  },
  {
    title: "a delivery option next to a system event with a webhook",
    mine: { deliveryBestEffort: true },
    theirs: {
      payload: { kind: "systemEvent", text: "Their event" },
      sessionTarget: "main",
      delivery: { mode: "webhook", to: "https://example.test/new" },
    },
    merged: {
      deliveryBestEffort: true,
      deliveryMode: "webhook",
      deliveryTo: "https://example.test/new",
      payloadKind: "systemEvent",
      sessionTarget: "main",
    },
  },
  {
    title: "a new recipient when someone else chose a system event with a webhook",
    mine: { deliveryTo: "mine" },
    theirs: {
      payload: { kind: "systemEvent", text: "Their event" },
      sessionTarget: "main",
      delivery: { mode: "webhook", to: "https://example.test/new" },
    },
    merged: { deliveryMode: "announce", deliveryTo: "mine", payloadKind: "agentTurn" },
  },
  {
    title: "a start time when both turned on active hours",
    saved: { activeHours: undefined },
    mine: { activeHoursEnabled: true, activeHoursStart: "08:00" },
    theirs: { activeHours: { start: "09:00", end: "18:00" } },
    merged: { activeHoursEnabled: true, activeHoursStart: "08:00", activeHoursEnd: "18:00" },
  },
  {
    title: "a time when both switched to a cron schedule",
    saved: { schedule: { kind: "every", everyMs: 3_600_000 } },
    mine: { scheduleKind: "cron", cronExpr: "0 8 * * *" },
    theirs: { schedule: { kind: "cron", expr: "0 6 * * *", tz: "Asia/Tokyo" } },
    merged: { scheduleKind: "cron", cronExpr: "0 8 * * *" },
  },
  {
    title: "a name next to a new schedule",
    mine: { name: "My name" },
    theirs: { schedule: { kind: "every", everyMs: 7_200_000 } },
    merged: { name: "My name", scheduleKind: "every", everyAmount: "2", everyUnit: "hours" },
  },
] as const)("keeps $title", ({ mine, theirs, merged, ...row }) => {
  const base = {
    payload: task,
    delivery,
    sessionTarget: "isolated",
    schedule: { kind: "cron", expr: "0 7 * * *", tz: "UTC" },
    activeHours: { start: "09:00", end: "17:00" },
    trigger: { script: "return saved;" },
    ...("saved" in row && row.saved),
  } as const;
  const job = createCronJob("shared", "Shared", { ...base, configRevision: "first" });
  const latest = createCronJob("shared", "Shared", {
    ...base,
    ...theirs,
    configRevision: "second",
  });
  const state = createStateWithRequest(vi.fn(), { cronJobs: [latest] });
  cron.startCronEdit(state, job);
  const form = { ...state.cronForm, ...mine };
  cron.resumeCronDraft(state, { job, form, conflict: null }, latest);
  expect(state.cronForm).toMatchObject(merged);
});
