import { describe, expect, it } from "vitest";
import {
  assertExternalSourceScheduleSupport,
  assertScriptPayloadSupport,
  assertSupportedJobSpec,
  assertTriggerSupport,
} from "./jobs-validation.js";

describe("cron target and payload guidance", () => {
  it.each(["current", "session:agent:main:dashboard:continuation"] as const)(
    "names %s and the agent-turn fix for a system event",
    (sessionTarget) => {
      expect(() =>
        assertSupportedJobSpec({ sessionTarget, payload: { kind: "systemEvent" } }),
      ).toThrow(
        `cron sessionTarget "${sessionTarget}" cannot run systemEvent: systemEvent only runs in the main session; for sessionTarget "${sessionTarget}" use payload {kind:"agentTurn",message}`,
      );
    },
  );

  it.each(["current", "session:agent:main:dashboard:continuation"] as const)(
    "explains headless scripts and the conversation-turn fix for %s",
    (sessionTarget) => {
      expect(() => assertSupportedJobSpec({ sessionTarget, payload: { kind: "script" } })).toThrow(
        `cron sessionTarget "${sessionTarget}" cannot run script payloads: scripts run headless and support only "main" or "isolated"; to run a turn in an existing conversation use payload {kind:"agentTurn",message} with sessionTarget "session:<key>"`,
      );
    },
  );

  it("names the valid payloads for isolated jobs", () => {
    expect(() =>
      assertSupportedJobSpec({ sessionTarget: "isolated", payload: { kind: "systemEvent" } }),
    ).toThrow(
      'cron sessionTarget "isolated" requires payload.kind="agentTurn", "command", or "script"',
    );
  });

  it("accepts ordinary agent turns in the main session", () => {
    expect(() =>
      assertSupportedJobSpec({ sessionTarget: "main", payload: { kind: "agentTurn" } }),
    ).not.toThrow();
  });
});

describe("event source schedule validation", () => {
  it("checks the stored event shape even when the source plugin is unavailable", () => {
    const schedule = { kind: "event" as const, source: "retired-source", options: {} };
    expect(() =>
      assertExternalSourceScheduleSupport({
        schedule,
        payload: { kind: "agentTurn", message: "Handle the event." },
      }),
    ).not.toThrow();
    expect(() =>
      assertExternalSourceScheduleSupport({
        schedule: { ...schedule, source: "invalid source" },
        payload: { kind: "agentTurn", message: "Handle the event." },
      }),
    ).toThrow("event schedules require");
    expect(() =>
      assertExternalSourceScheduleSupport({
        schedule,
        payload: { kind: "command", argv: ["echo", "event"] },
      }),
    ).toThrow("event schedules require");
  });
});

const triggerJob = {
  payload: { kind: "agentTurn" as const, message: "check" },
  schedule: { kind: "every" as const, everyMs: 30_000 },
  trigger: { script: "json({ fire: true })" },
};

describe("cron trigger enablement", () => {
  it("allows triggers by default when cron.triggers is omitted", () => {
    expect(() =>
      assertTriggerSupport(triggerJob, {
        cronConfig: {},
        validateAuthoredTrigger: true,
      }),
    ).not.toThrow();
  });

  it("rejects triggers when the operator explicitly opts out", () => {
    expect(() =>
      assertTriggerSupport(triggerJob, {
        cronConfig: { triggers: { enabled: false } },
        validateAuthoredTrigger: true,
      }),
    ).toThrow(
      "cron triggers are disabled because the operator set cron.triggers.enabled: false; remove it or set it to true",
    );
  });
});

describe("cron save-time tool caps", () => {
  const check = (toolsAllow: string[], script = "await exec({})") =>
    assertTriggerSupport(
      { ...triggerJob, trigger: { script }, payload: { ...triggerJob.payload, toolsAllow } },
      { validateAuthoredTrigger: true, lint: true },
    );

  it("validates script payload caps while preserving legacy uncapped scripts", () => {
    const checkPayload = (toolsAllow?: string[]) =>
      assertScriptPayloadSupport(
        { payload: { kind: "script", script: "await read({})", toolsAllow } },
        { lint: true },
      );
    expect(() => checkPayload([])).toThrow(
      "cron script payload would fail on every run: it calls read()",
    );
    checkPayload(["read"]);
    checkPayload();
  });

  it("checks empty and restrictive caps without rejecting aliases or local bindings", () => {
    expect(() => check([])).toThrow("calls exec(), which is not in this job's payload.toolsAllow");
    expect(() => check(["read"])).toThrow("calls exec()");
    check(["group:runtime"]);
    check(["bash"]);
    check([], "const exec = () => true; exec();");
    check([], "json({ fire: false })");
    check(["group:custom"]);
  });
});

it("checks changed caps without treating them as newly authored disabled triggers", () => {
  const check = (toolsAllow: string[]) =>
    assertTriggerSupport(
      {
        ...triggerJob,
        trigger: { script: "await exec({})" },
        payload: { ...triggerJob.payload, toolsAllow },
      },
      { cronConfig: { triggers: { enabled: false } }, validateAuthoredTrigger: false, lint: true },
    );
  check(["exec"]);
  expect(() => check([])).toThrow("calls exec()");
});
