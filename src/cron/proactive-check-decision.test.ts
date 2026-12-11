import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { AgentDefaultsBaseSchema } from "../config/zod-schema.agent-defaults-base.js";
import type { DecisionOutcome } from "../decisions/host-outcomes.js";
import { decideProactiveCheck } from "./proactive-check-decision.js";
import type { CronStoredJob } from "./types.js";

const fixture = vi.hoisted(() => ({ config: {} as OpenClawConfig }));
const evaluate = vi.hoisted(() =>
  vi.fn<typeof import("../decisions/runtime.js").evaluateDecisionInRegistry>(),
);
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  getRuntimeConfig: () => fixture.config,
}));
vi.mock("../decisions/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../decisions/runtime.js")>()),
  evaluateDecisionInRegistry: evaluate,
}));

const eligible = (): OpenClawConfig => ({
  agents: {
    defaults: AgentDefaultsBaseSchema.parse({
      experimental: { decisionAssistance: true },
      decisionModel: "nace/drex-max-v1.2",
    }),
  },
});
const job = {
  id: "proactive",
  name: "Proactive check (ops)",
  payload: { kind: "agentTurn", message: "Review your checklist.", skipIfScratchEmpty: true },
  state: { lastRunAtMs: Date.parse("2026-12-11T15:00:00Z") },
} as CronStoredJob;
const params = (checklist = "Idle: nothing pending.") => ({
  job,
  agentId: "ops",
  checklist,
  nowMs: Date.parse("2026-12-11T15:30:00Z"),
  timeZone: "UTC",
  assertCurrent: () => {},
});
const chose = (choice: string): DecisionOutcome => ({
  status: "ok",
  result: {
    model: "drex-max-v1.2",
    answers: { activity: { type: "choice", choice, probabilities: { [choice]: 0.9 } } },
  },
  provenance: { providerId: "nace", rubricVersion: "1", runtimeGeneration: "g" },
});

it("asks only when Decision assistance is on and the checklist is short", async () => {
  fixture.config = {};
  await expect(decideProactiveCheck(params())).resolves.toBe("run");
  fixture.config = eligible();
  await expect(decideProactiveCheck(params("x".repeat(8_001)))).resolves.toBe("run");
  expect(evaluate).not.toHaveBeenCalled();
});

it.each([
  { name: "a skip choice", outcome: chose("skip"), expected: "skip" },
  { name: "a run choice", outcome: chose("run"), expected: "run" },
  {
    name: "unavailability",
    outcome: { status: "unavailable", reason: "overloaded" },
    expected: "run",
  },
] as const)("maps $name to $expected", async ({ outcome, expected }) => {
  fixture.config = eligible();
  evaluate.mockReset().mockResolvedValueOnce(outcome);
  await expect(decideProactiveCheck(params())).resolves.toBe(expected);
  const call = evaluate.mock.calls[0]!;
  const [batch, options] = call;
  const canDispatch = call[6];
  expect(batch.state).toEqual({
    automation: "Proactive check (ops)",
    instructions: "Review your checklist.",
    checklist: "Idle: nothing pending.",
    now: "Fri 2026-12-11 15:30 UTC",
    lastRun: "Fri 2026-12-11 15:00 UTC",
  });
  expect(Object.keys(batch.questions)).toEqual(["activity"]);
  expect(options).toMatchObject({ agentId: "ops", purpose: "automation.proactive-check" });
  // Opting out before dispatch closes the admitted request.
  expect(canDispatch?.()).toBe(true);
  fixture.config = {};
  expect(canDispatch?.()).toBe(false);
});
