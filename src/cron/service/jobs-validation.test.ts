import { describe, expect, it } from "vitest";
import {
  assertExternalSourceScheduleSupport,
  assertExecutionPolicy,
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

  it.each(["main", "current", "session:agent:main:dashboard:continuation"] as const)(
    "rejects a token budget the %s route would never enforce",
    (sessionTarget) => {
      expect(() =>
        assertSupportedJobSpec({
          sessionTarget,
          payload: { kind: "agentTurn", tokenBudget: 5_000 },
        }),
      ).toThrow(`cron sessionTarget "${sessionTarget}" cannot use tokenBudget`);
      expect(() =>
        assertSupportedJobSpec({
          sessionTarget: "isolated",
          payload: { kind: "agentTurn", tokenBudget: 5_000 },
        }),
      ).not.toThrow();
    },
  );
});

describe("scheduled message edit declarations", () => {
  const target = {
    channel: "telegram",
    accountId: "default",
    target: "-1001:topic:1",
    messageId: "42",
  };
  it("accepts an exact agent-turn scope and explicit empty revocation", () => {
    for (const messageEditTargets of [[target], []]) {
      expect(() =>
        assertExecutionPolicy({
          payload: { kind: "agentTurn", message: "update", toolsAllow: ["message"] },
          messageEditTargets,
        }),
      ).not.toThrow();
    }
  });
  it.each([
    { ...target, target: "" },
    { ...target, accountId: " " },
    { ...target, action: "delete" },
  ])("rejects malformed or broadened declarations %j", (declaration) => {
    expect(() =>
      assertExecutionPolicy({
        payload: { kind: "agentTurn", message: "update" },
        messageEditTargets: [declaration],
      }),
    ).toThrow("requires exact channel, accountId, target, and messageId strings");
  });
  it("does not grant headless scripts an edit scope", () => {
    expect(() =>
      assertExecutionPolicy({
        payload: { kind: "script", script: "return {}" },
        messageEditTargets: [target],
      }),
    ).toThrow("requires an agentTurn payload");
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
  schedule: { kind: "every" as const, everyMs: 30_000 },
  trigger: { script: "json({ fire: true })" },
  payload: { kind: "agentTurn" as const, message: "check" },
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
