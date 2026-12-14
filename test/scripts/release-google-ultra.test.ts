import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
type Workflow = {
  jobs: Record<
    string,
    {
      needs?: string[];
      uses?: string;
      outputs?: Record<string, string>;
      "cache-mode"?: string;
      steps?: {
        id?: string;
        name: string;
        run?: string;
        with?: Record<string, string>;
        env?: Record<string, string>;
      }[];
    }
  >;
};
const releaseChecks = parse(
  readFileSync(".github/workflows/openclaw-release-checks.yml", "utf8"),
) as Workflow;
const reusable = parse(
  readFileSync(".github/workflows/google-ultra-release-reusable.yml", "utf8"),
) as Workflow;

function between(script: string | undefined, start: string, end: string) {
  const begin = script?.indexOf(start) ?? -1;
  const finish = script?.indexOf(end, begin + start.length) ?? -1;
  if (!script || begin < 0 || finish < 0) {
    throw new Error("Release workflow shell block not found");
  }
  return script.slice(begin, finish);
}

const select = between(
  releaseChecks.jobs.resolve_target?.steps?.find((step) => step.name === "Capture selected inputs")
    ?.run,
  "google_ultra_scheduled=false",
  'if [[ "$phase" == "candidate" ]]',
);
const verify = between(
  releaseChecks.jobs.summary?.steps?.find((step) => step.name === "Verify release check results")
    ?.run,
  'if [[ "$GOOGLE_ULTRA_SELECTED" == true ]]',
  "release_check_items=(",
);

describe("Google AI Ultra stable release validation", () => {
  it.each([
    ["stable", "true", "", "openclaw/openclaw", "true"],
    ["full", "true", "", "openclaw/openclaw", "true"],
    ["beta", "true", "", "openclaw/openclaw", "false"],
    ["stable", "false", "", "openclaw/openclaw", "false"],
    ["stable", "true", "repo:other", "openclaw/openclaw", "false"],
    ["stable", "true", "", "fork/openclaw", "false"],
  ])("selects for %s, live=%s, filter=%s, repo=%s: %s", (profile, live, filter, repo, expected) => {
    const result = spawnSync(
      "bash",
      ["-eu", "-c", select + '\nprintf "%s" "$google_ultra_scheduled"'],
      {
        encoding: "utf8",
        env: {
          release_profile: profile,
          live_e2e_scheduled: live,
          live_suite_filter: filter,
          GITHUB_REPOSITORY: repo,
          GITHUB_REF: "refs/heads/release-ci/aaaaaaaaaaaa-1",
          GITHUB_SHA: "a".repeat(40),
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(expected);
  });

  it.each([
    ["main-qualification", "refs/heads/release-ci/aaaaaaaaaaaa-1"],
    ["postpublish-confidence", "refs/heads/release-ci/aaaaaaaaaaaa-1"],
    ["publish", "refs/heads/main"],
    ["publish", "refs/heads/release-ci/bbbbbbbbbbbb-1"],
  ])("does not select Ultra for purpose=%s on %s", (purpose, ref) => {
    const result = spawnSync(
      "bash",
      ["-eu", "-c", select + '\nprintf "%s" "$google_ultra_scheduled"'],
      {
        encoding: "utf8",
        env: {
          release_profile: "stable",
          live_e2e_scheduled: "true",
          live_suite_filter: "",
          GITHUB_REPOSITORY: "openclaw/openclaw",
          VALIDATION_PURPOSE_INPUT: purpose,
          GITHUB_REF: ref,
          GITHUB_SHA: "a".repeat(40),
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("false");
  });

  it.each([
    ["true", "false", "skipped", 1],
    ["true", "true", "skipped", 1],
    ["true", "true", "failure", 1],
    ["true", "true", "cancelled", 1],
    ["true", "true", "success", 0],
    ["false", "false", "skipped", 0],
  ])(
    "verifies selected=%s, configured=%s, result=%s: %s",
    (selected, configured, result, expected) => {
      const summary = join(tempDirs.make("ultra-summary-"), "summary");
      const verification = spawnSync(
        "bash",
        ["-eu", "-c", "failed=0\n" + verify + '\nexit "$failed"'],
        {
          encoding: "utf8",
          env: {
            GOOGLE_ULTRA_SELECTED: selected,
            GOOGLE_ULTRA_RUNNER_CONFIGURED: configured,
            GOOGLE_ULTRA_RESULT: result,
            GITHUB_STEP_SUMMARY: summary,
          },
        },
      );
      expect(verification.status, verification.stderr).toBe(expected);
    },
  );

  it("uses the protected reusable job as a release summary dependency", () => {
    expect(releaseChecks.jobs.summary?.needs).toContain("google_ultra_release_check");
    expect(releaseChecks.jobs.google_ultra_release_check?.uses).toBe(
      "./.github/workflows/google-ultra-release-reusable.yml",
    );
  });

  it("requires exact protected approval before any checkout and rejects missing or different approval", () => {
    const steps = reusable.jobs.probe?.steps ?? [];
    const gate = steps[0];
    expect(gate?.name).toBe("Require the separately approved candidate commit");
    expect(gate?.env).toEqual({
      ADMITTED_SHA: "${{ needs.admit.outputs.target_sha }}",
      APPROVED_SHA: "${{ secrets.OPENCLAW_GOOGLE_ULTRA_APPROVED_CANDIDATE_SHA }}",
    });
    expect(gate?.run).toBeDefined();
    const candidate = "a".repeat(40);
    for (const [admitted, approved, status] of [
      [candidate, candidate, 0],
      [candidate, "", 1],
      [candidate, "b".repeat(40), 1],
      ["", candidate, 1],
      ["main", "main", 1],
    ] as const) {
      const result = spawnSync("bash", ["-eu", "-c", gate?.run ?? "false"], {
        encoding: "utf8",
        env: { ADMITTED_SHA: admitted, APPROVED_SHA: approved },
      });
      expect(result.status).toBe(status);
      expect(result.stdout + result.stderr).not.toContain(candidate);
    }
  });

  it("denies Actions cache access to the credentialed candidate job", () => {
    expect(reusable.jobs.probe?.["cache-mode"]).toBe("none");
  });

  it.each([
    ["refs/heads/release-ci/aaaaaaaaaaaa-1", "b".repeat(40)],
    ["refs/heads/release-ci/bbbbbbbbbbbb-1", "a".repeat(40)],
    ["refs/heads/main", "a".repeat(40)],
  ])(
    "rejects an inadmissible transport %s and reusable revision %s before fetching",
    (ref, probeSha) => {
      const script = reusable.jobs.admit?.steps?.find(
        (step) => step.name === "Verify protected source lineage before runner admission",
      )?.run;
      expect(script).toBeDefined();
      const q = "a".repeat(40);
      const result = spawnSync("bash", ["-c", script ?? "false"], {
        encoding: "utf8",
        env: {
          GITHUB_REPOSITORY: "openclaw/openclaw",
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REF: ref,
          GITHUB_SHA: q,
          CALLER_WORKFLOW: "openclaw/openclaw/.github/workflows/openclaw-release-checks.yml@" + ref,
          QUALIFICATION_SHA: q,
          PROBE_JOB: JSON.stringify({ workflow_sha: probeSha }),
          TARGET_SHA: "c".repeat(40),
        },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "Expected the upstream Release Checks controller and exact source SHAs",
      );
    },
  );

  it.skipIf(process.platform !== "linux")(
    "emits only the exact commit that hosted lineage admits",
    () => {
      const lineage = reusable.jobs.admit?.steps?.find((step) => step.id === "lineage");
      expect(lineage?.run).toBeDefined();
      expect(reusable.jobs.admit?.outputs?.target_sha).toBe(
        "${{ steps.lineage.outputs.target_sha }}",
      );
      const checkout = reusable.jobs.probe?.steps?.find(
        (step) => step.name === "Checkout exact selected source",
      );
      expect(checkout?.with?.ref).toBe(
        "${{ secrets.OPENCLAW_GOOGLE_ULTRA_APPROVED_CANDIDATE_SHA }}",
      );

      const repo = tempDirs.make("ultra-lineage-fixture-");
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          [
            "-C",
            repo,
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            ...args,
          ],
          { encoding: "utf8" },
        ).trim();
      git("init", "--quiet", "--initial-branch=main");
      git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "candidate");
      const candidate = git("rev-parse", "HEAD");
      git("checkout", "--quiet", "-b", "not-admitted");
      git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "not on main");
      const rejected = git("rev-parse", "HEAD");
      const q = "a".repeat(40);
      const ref = "refs/heads/release-ci/aaaaaaaaaaaa-1";
      for (const target of [candidate, rejected]) {
        const temp = tempDirs.make("ultra-admit-");
        const output = join(temp, "output");
        const result = spawnSync("bash", ["-c", lineage?.run ?? "false"], {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "url." + repo + ".insteadOf",
            GIT_CONFIG_VALUE_0: "https://github.com/openclaw/openclaw.git",
            GITHUB_REPOSITORY: "openclaw/openclaw",
            GITHUB_EVENT_NAME: "workflow_dispatch",
            GITHUB_REF: ref,
            GITHUB_SHA: q,
            CALLER_WORKFLOW:
              "openclaw/openclaw/.github/workflows/openclaw-release-checks.yml@" + ref,
            QUALIFICATION_SHA: q,
            PROBE_JOB: JSON.stringify({ workflow_sha: q }),
            TARGET_SHA: target,
            CONTEXT_REF: "",
            RUNNER_TEMP: temp,
            GITHUB_OUTPUT: output,
          },
        });
        if (target === candidate) {
          expect(result.status, result.stderr).toBe(0);
          expect(readFileSync(output, "utf8")).toBe("target_sha=" + candidate + "\n");
        } else {
          expect(result.status).toBeGreaterThan(0);
          expect(existsSync(output)).toBe(false);
        }
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "rejects missing OAuth despite ambient keys",
    () => {
      const home = tempDirs.make("ultra-home-");
      const state = join(home, ".openclaw-release-google-ultra");
      mkdirSync(state, { mode: 0o700 });
      const result = spawnSync("bash", ["scripts/release-google-ultra.sh"], {
        encoding: "utf8",
        timeout: 25_000,
        env: {
          PATH: dirname(resolveTestNodeExecPath()) + ":/usr/bin:/bin",
          RUNNER_ENVIRONMENT: "self-hosted",
          RUNNER_TEMP: tempDirs.make("ultra-runner-temp-"),
          HOME: home,
          GEMINI_API_KEY: "synthetic-not-a-live-key",
          GOOGLE_API_KEY: "synthetic-not-a-live-key",
        },
      });
      expect(result.status, result.error?.message ?? result.stderr).toBe(1);
      expect(result.stdout, result.stderr).toContain(
        "Missing a single usable, device-bound Google AI Ultra OAuth profile",
      );
      expect(result.stdout).toContain("Ask the credential owner to provision or renew");
      expect(result.stdout + result.stderr).not.toContain("synthetic-not-a-live-key");
    },
    30_000,
  );
});
