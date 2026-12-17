import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { parse } from "yaml";

const steps = (workflow: string, job: string) =>
  (
    parse(readFileSync(`.github/workflows/${workflow}.yml`, "utf8")) as {
      jobs: Record<string, { steps: { name?: string; if?: string; uses?: string }[] }>;
    }
  ).jobs[job]!.steps;

it.each([
  ["openclaw-live-and-e2e-checks-reusable", "validate_docker_lanes"],
  ["openclaw-qa-live-suites", "validate_live_provider_suites"],
  ["openclaw-qa-live-suites", "validate_live_docker_provider_suites"],
])("reclaims disk before setup only on selected hosted Linux jobs: %s %s", (workflow, job) => {
  const jobSteps = steps(workflow, job);
  const cleanupIndex = jobSteps.findIndex((step) => step.name === "Reclaim hosted runner disk");
  expect(cleanupIndex).toBeGreaterThanOrEqual(0);
  const cleanup = jobSteps[cleanupIndex]!;
  const setupIndex = jobSteps.findIndex((step) => step.uses?.includes("setup-"));
  expect(cleanupIndex).toBeLessThan(setupIndex);
  const admitted = (environment: string, os: string) =>
    runInNewContext(cleanup.if!, {
      runner: { environment, os },
    });
  expect(admitted("github-hosted", "Linux")).toBe(true);
  expect(admitted("self-hosted", "Linux")).toBe(false);
  expect(admitted("github-hosted", "Windows")).toBe(false);
  expect(admitted("github-hosted", "macOS")).toBe(false);
});
