import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { readWorkflow, runWorkflowShellScript } from "./ci-workflow.test-support.js";

const scenarioId = "google-ai-ultra-oauth";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("Google plan QA in the standard parity suite", () => {
  it.each([
    ["beta", "candidate", true, true],
    ["beta", "baseline", true, true],
    ["beta", "candidate", false, false],
    ["beta", "baseline", false, false],
    ["stable", "candidate", true, false],
    ["full", "baseline", true, false],
  ])(
    "selects the mock scenario for %s/%s (checkout supports it: %s) = %s",
    (profile, lane, capable, selected) => {
      const workflow = readWorkflow(".github/workflows/openclaw-release-checks.yml");
      const job = workflow.jobs?.qa_lab_parity_lane_release_checks;
      const run = job?.steps?.find(
        (step: { id?: string; run?: string }) => step.id === "run_lane",
      )?.run;
      expect(run).toBeDefined();
      expect(workflow.jobs).not.toHaveProperty("qa_google_plan_mock_release_checks");
      const result = runWorkflowShellScript('pnpm() { printf "%s\\n" "$@"; }\n' + run, {
        cwd: capable ? process.cwd() : tempDirs.make("old-beta-checkout-"),
        env: {
          QA_PARITY_LANE: lane,
          QA_RELEASE_PROFILE: profile,
          QA_PARITY_CONCURRENCY: "1",
          QA_PARITY_OUTPUT_DIR: lane,
          OPENCLAW_CI_OPENAI_MODEL: "openai/gpt-5.6-luna",
        },
      });
      expect(result.status, result.stderr).toBe(0);
      const args = result.stdout.trim().split("\n");
      expect(args.slice(0, 7)).toEqual([
        "openclaw",
        "qa",
        "suite",
        "--provider-mode",
        "mock-openai",
        "--parity-pack",
        "agentic",
      ]);
      const scenarioIndex = args.indexOf("--scenario");
      if (selected) {
        expect(args.slice(scenarioIndex, scenarioIndex + 2)).toEqual(["--scenario", scenarioId]);
      } else {
        expect(scenarioIndex).toBe(-1);
      }
    },
  );
});
