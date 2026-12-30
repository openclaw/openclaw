import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { readWorkflow } from "./ci-workflow.test-support.js";

function admit({ dayUsed = 0, teamId = "fixture-org" }) {
  const window = { limit: 2400, used: 0, remaining: 2400 };
  const limits = {
    teamId,
    canStart: true,
    starts: {
      day: { limit: 2400, used: dayUsed, remaining: 2400 - dayUsed },
      hour: window,
      minute: window,
    },
  };
  return spawnSync(process.execPath, ["scripts/gateway-e2e-admission.mts"], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      BOAT_API_KEY: "fixture-key",
      BOAT_ORG: "fixture-org",
      NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(
        `globalThis.fetch = async () => ({ ok: true, json: async () => (${JSON.stringify(limits)}) });`,
      )}`,
    },
  });
}

it.each([
  ["runs when a full PR run still fits", { dayUsed: 1900 }, { status: 0, stdout: "run=true\n" }],
  ["leaves the last starts to PRs", { dayUsed: 1901 }, { status: 0, stdout: "run=false\n" }],
  ["rejects another account's limits", { teamId: "other-org" }, { status: 1, stdout: "" }],
])("%s", (_name, options, result) => {
  expect(admit(options)).toMatchObject(result);
});

it("runs the same Gateway suites as full validation", () => {
  const scheduled = readWorkflow(".github/workflows/gateway-e2e-schedule.yml").jobs.gateway;
  const full = readWorkflow(".github/workflows/openclaw-live-and-e2e-checks-reusable.yml").jobs
    .validate_repo_e2e_gateway;
  expect(scheduled.uses).toBe(full.uses);
  expect(scheduled.with.build_profile).toBe(full.with.build_profile);
  expect(JSON.parse(scheduled.with.suites)).toEqual(JSON.parse(full.with.suites));
});
