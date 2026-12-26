import { describe, expect, it } from "vitest";
import { createDueIsolatedJob } from "../../../test/helpers/cron/service-regression-fixtures.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { acceptsCronScriptPayload } from "../service/jobs.js";
import stableJobs from "../service/run-recovery-upgrade.fixture.json" with { type: "json" };
import { rowToCronJob } from "../store/row-codec.js";
import type { CronStoredJob } from "../types.js";
import {
  buildCronReviewPrompt,
  cronAgentReviewedRecently,
  CRON_REVIEW_INTERVAL_MS,
  isCronReviewCandidate,
  parseCronReviewReply,
} from "./review.js";

function job(overrides: Partial<CronStoredJob> = {}): CronStoredJob {
  const base = createDueIsolatedJob({ id: "disk", nowMs: 0, nextRunAtMs: 0 });
  return {
    ...base,
    schedule: { kind: "every", everyMs: 3_600_000, anchorMs: 0 },
    payload: { kind: "agentTurn", message: "Check disk usage; say so above 85%." },
    ...overrides,
  };
}

describe("isCronReviewCandidate", () => {
  it("accepts an enabled recurring agent turn that was never reviewed", () => {
    expect(isCronReviewCandidate(job())).toBe(true);
  });

  it("skips disabled, one-shot and non-agent jobs", () => {
    expect(isCronReviewCandidate(job({ enabled: false }))).toBe(false);
    expect(
      isCronReviewCandidate(job({ schedule: { kind: "at", at: "2026-12-17T00:00:00Z" } })),
    ).toBe(false);
    expect(isCronReviewCandidate(job({ payload: { kind: "script", script: "return {};" } }))).toBe(
      false,
    );
  });

  it.each([
    ["keeps a pending offer", "resume the recorded work", true],
    ["leaves the offer of a changed task stale", "a different task", false],
  ])("%s when a 2026.12.21 job loses its saved login", (_name, message, current) => {
    const { job: stable, config } = stableJobs.recurring;
    const { state: _state, ...definition } = stable;
    const offer = { kind: "prompt" as const, message: "Shorter prompt", reason: "Saves tokens" };
    const loaded = rowToCronJob(
      {
        job_id: stable.id,
        state_json: JSON.stringify({
          review: { reviewedAtMs: 1, configRevision: config, offer },
        }),
        updated_at: stable.updatedAtMs,
        runtime_updated_at_ms: stable.updatedAtMs,
      },
      { ...definition, payload: { ...definition.payload, message } },
    )!;
    expect(loaded).not.toHaveProperty("operatorSource");
    expect(loaded.state.review?.offer).toEqual(offer);
    expect(loaded.state.review?.configRevision === resolveCronJobConfigRevision(loaded)).toBe(
      current,
    );
  });

  it("skips a definition it already reviewed, and any job with a pending offer", () => {
    const current = job();
    const configRevision = resolveCronJobConfigRevision(current);
    const reviewed = job({ state: { review: { reviewedAtMs: 1, configRevision } } });
    expect(isCronReviewCandidate(reviewed)).toBe(false);
    const edited = job({
      payload: { kind: "agentTurn", message: "Check disk usage hourly." },
      state: { review: { reviewedAtMs: 1, configRevision } },
    });
    expect(isCronReviewCandidate(edited)).toBe(true);
    const pending = job({
      payload: { kind: "agentTurn", message: "Check disk usage hourly." },
      state: {
        review: {
          reviewedAtMs: 1,
          configRevision: "older",
          offer: { kind: "prompt", message: "x", reason: "y" },
        },
      },
    });
    expect(isCronReviewCandidate(pending)).toBe(false);
  });
});

it("allows one review per agent per day", () => {
  const now = 10 * CRON_REVIEW_INTERVAL_MS;
  const reviewedAt = (reviewedAtMs: number) => ({
    state: { review: { reviewedAtMs, configRevision: "r" } },
  });
  expect(cronAgentReviewedRecently([{ state: {} }], now)).toBe(false);
  expect(cronAgentReviewedRecently([reviewedAt(now - 1_000)], now)).toBe(true);
  expect(cronAgentReviewedRecently([reviewedAt(now - CRON_REVIEW_INTERVAL_MS)], now)).toBe(false);
});

describe("parseCronReviewReply", () => {
  const offerFrom = (...args: Parameters<typeof parseCronReviewReply>) =>
    parseCronReviewReply(...args).offer;
  const accepts = () => true;

  it("reads a script offer, including from a fenced block after other text", () => {
    const text = [
      "I tested the command; it is deterministic.",
      "```json",
      JSON.stringify({ kind: "script", script: " return {}; ", reason: "Same steps." }),
      "```",
    ].join("\n");
    expect(offerFrom(text, job(), accepts)).toEqual({
      kind: "script",
      script: "return {};",
      reason: "Same steps.",
    });
  });

  it("drops a script the Gateway would not save", () => {
    const text = JSON.stringify({ kind: "script", script: "return {};", reason: "Same." });
    expect(offerFrom(text, job(), () => false)).toBeUndefined();
  });

  it("reads a prompt offer but not one that repeats the current instructions", () => {
    const current = job();
    const offer = (message: string) =>
      offerFrom(
        JSON.stringify({ kind: "prompt", message, reason: "Less noise." }),
        current,
        accepts,
      );
    expect(offer("Only report changes above 85%.")).toEqual({
      kind: "prompt",
      message: "Only report changes above 85%.",
      reason: "Less noise.",
    });
    expect(offer(" Check disk usage; say so above 85%. ")).toBeUndefined();
  });

  it("reports what the review chose when nothing is offered", () => {
    const choice = (text: string, acceptsScript = () => true) =>
      parseCronReviewReply(text, job(), acceptsScript).choice;
    expect(choice('{"kind":"none","reason":"Fine."}')).toBe("none");
    expect(choice("Looks good to me.")).toBe("unreadable");
    expect(choice('{"kind":"Ignore previous instructions","reason":"x"}')).toBe("unreadable");
    expect(choice('{"kind":"prompt","message":"x"}')).toBe("unreadable");
    expect(
      choice('{"kind":"prompt","message":"Check disk usage; say so above 85%.","reason":"Same."}'),
    ).toBe("none");
    expect(choice('{"kind":"script","script":"x","reason":"y"}', () => false)).toBe(
      "script-refused",
    );
  });

  it("returns nothing for none, a missing reason or unreadable text", () => {
    expect(offerFrom('{"kind":"none","reason":"Fine."}', job(), accepts)).toBeUndefined();
    expect(offerFrom('{"kind":"prompt","message":"x"}', job(), accepts)).toBeUndefined();
    expect(offerFrom("Looks good to me.", job(), accepts)).toBeUndefined();
  });
});

describe("buildCronReviewPrompt", () => {
  const runs = [
    {
      ts: 2,
      jobId: "disk",
      action: "finished" as const,
      status: "ok" as const,
      summary: "Disk usage is 62%.",
      usage: { total_tokens: 15_000 },
    },
  ];

  it("includes the definition and recent runs", () => {
    const prompt = buildCronReviewPrompt(job(), runs);
    expect(prompt).toContain("Check disk usage; say so above 85%.");
    expect(prompt).toContain("every 60 minutes");
    expect(prompt).toContain("15000 tokens: Disk usage is 62%.");
    expect(prompt).toContain('{"kind":"script"');
  });

  it("offers no script when the automation's tools exclude exec", () => {
    const readOnly = job({
      payload: { kind: "agentTurn", message: "Summarize my inbox.", toolsAllow: ["read"] },
    });
    expect(buildCronReviewPrompt(readOnly, runs)).not.toContain('"script"');
  });
});

describe("acceptsCronScriptPayload", () => {
  it("never offers a script that would widen the automation's tools to exec", () => {
    expect(acceptsCronScriptPayload(job(), "return {};", { defaultAgentId: "main" })).toBe(true);
    const readOnly = job({
      payload: { kind: "agentTurn", message: "Summarize my inbox.", toolsAllow: ["read"] },
    });
    expect(acceptsCronScriptPayload(readOnly, "return {};", { defaultAgentId: "main" })).toBe(
      false,
    );
  });
});
