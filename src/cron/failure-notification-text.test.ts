import { describe, expect, it } from "vitest";
import { FAILOVER_REASONS } from "../agents/failover/signal.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { cronFailureDetailLines, cronRefusalDetail } from "./failure-notification-text.js";

const GENERIC_DETAIL = "Check automation history for details.";

describe("cronFailureDetailLines", () => {
  it.each([
    [
      "timeout",
      { kind: "command-timeout", mode: "wall-clock" },
      ["The automation ran out of time."],
    ],
    [
      "timeout",
      { kind: "agent-stall", classification: "execution_deadline" },
      [
        "Latest run: The automation ran out of time.",
        "Check automation history to see where it stopped.",
      ],
    ],
    [
      "server_error",
      { kind: "script-failure", source: "trigger", code: "runtime_unavailable" },
      [
        "A service error interrupted the automation.",
        "Check automation history to see where it stopped.",
      ],
    ],
  ] as const)(
    "qualifies only modern model %s copy with producer detail in a streak",
    (reason, detail, expected) => {
      expect(
        cronFailureDetailLines(reason, detail, { latestRun: true, modelTarget: "automation" }),
      ).toEqual(expected);
    },
  );

  it("uses a distinct explanation for each known cause without exposing reason codes", () => {
    const explanations = FAILOVER_REASONS.filter(
      (reason) => reason !== "unknown" && reason !== "unclassified",
    ).map((reason) => cronFailureDetailLines(reason)[0]);
    expect(new Set(explanations).size).toBe(explanations.length);
    for (const explanation of explanations) {
      expect(explanation).toMatch(/^[A-Z].*\.$/);
      expect(explanation).not.toMatch(/^Cause:|_/);
    }
  });

  it.each(["unknown", "unclassified", undefined] as const)(
    "points to automation history when the cause is not known (%s)",
    (reason) => {
      expect(cronFailureDetailLines(reason, undefined, { latestRun: true })).toEqual([
        GENERIC_DETAIL,
      ]);
    },
  );

  it.each([
    [{ kind: "command-exit", exitCode: 7 } as const, ["Cause: command exited with code 7"]],
    [
      { kind: "token-budget", tokenBudget: 50_000 } as const,
      [
        "Cause: the run reached its token budget of 50,000 tokens.",
        "To let it do more, raise the budget in this automation’s Advanced settings.",
      ],
    ],
    [{ kind: "command-timeout", mode: "wall-clock" } as const, ["Cause: command timed out"]],
    [
      { kind: "command-timeout", mode: "no-output" } as const,
      ["Cause: command stopped after producing no output"],
    ],
    [
      { kind: "agent-stall", classification: "blocked_tool_call" } as const,
      [
        "Cause: blocked_tool_call",
        "The agent was blocked waiting on a tool call that made no progress.",
        "Review the tool's permissions and any blocked invocation, then rerun the automation.",
      ],
    ],
    [
      { kind: "agent-stall", classification: "other_cause" } as const,
      [
        "Cause: other_cause",
        "The agent run was stopped because its session became stuck.",
        "Check the automation history for details, then rerun if appropriate.",
      ],
    ],
  ])("renders closed producer detail %#", (detail, expected) => {
    expect(cronFailureDetailLines(undefined, detail, { latestRun: true })).toEqual(expected);
  });

  it("labels script failures by their producer", () => {
    expect(
      cronFailureDetailLines(undefined, {
        kind: "script-failure",
        source: "payload",
        code: "timeout",
      }),
    ).toEqual(["Cause: automation script timed out"]);
    expect(
      cronFailureDetailLines(undefined, {
        kind: "script-failure",
        source: "trigger",
        code: "timeout",
      }),
    ).toEqual(["Cause: trigger script timed out"]);
  });
});

describe("cronRefusalDetail", () => {
  it.each([
    ["gateway", "An administrator can take it over on the Automations page."],
    ["sandbox", "Create this automation again from your own chat."],
  ] as const)("names the step that works for a %s stream", (streamExecutionHost, step) => {
    expect(
      cronRefusalDetail("automation-owner-removed", makeCronJob({ streamExecutionHost })),
    ).toContain(step);
  });
});
