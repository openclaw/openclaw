import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { resolveWorkflowBash } from "../helpers/workflow-bash.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
describe.skipIf(process.platform === "win32")("stable closeout GitHub backoff", () => {
  const workflow = parse(
    readFileSync(".github/workflows/openclaw-stable-main-closeout.yml", "utf8"),
  );
  const installers = ["resolve", "verify"].map((job) =>
    workflow.jobs[job].steps.find(
      (step: { name: string }) => step.name === "Install GitHub API backoff helper",
    ),
  );
  const helper: string = installers[0].run.split("<<'BASH'\n")[1]?.split("\nBASH")[0];
  let bash: string;
  beforeAll(() => {
    bash = resolveWorkflowBash();
  });

  it.each([
    {
      name: "nonretryable failure",
      response: "printf 'HTTP 403: forbidden\\n' >&2; return 42",
      status: 42,
      output: "",
      error: "HTTP 403: forbidden",
      attempts: 1,
      sleeps: [],
    },
    {
      name: "retry exhaustion",
      response: 'printf \'HTTP 429: throttled on call %s\\n\' "$call" >&2; return "$((40 + call))"',
      status: 45,
      output: "",
      error: "HTTP 429: throttled on call 5",
      attempts: 5,
      sleeps: [5, 20, 45, 80, 125],
    },
    {
      name: "case-insensitive recovery",
      response:
        "if ((call < 3)); then printf 'RaTe LiMiT exceeded\\n' >&2; return 41; fi; printf 'recovered\\n'",
      status: 0,
      output: "recovered\n",
      error: "",
      attempts: 3,
      sleeps: [5, 20],
    },
    {
      name: "nonretryable failure after throttling",
      response:
        "if ((call == 1)); then printf 'rate limit exceeded\\n' >&2; return 41; fi; printf 'HTTP 403: forbidden\\n' >&2; return 42",
      status: 42,
      output: "",
      error: "HTTP 403: forbidden",
      attempts: 2,
      sleeps: [5],
    },
  ])("preserves command status and arguments through $name", (scenario) => {
    expect(installers[1]).toEqual(installers[0]);
    expect(helper).toContain("gh_with_retry()");
    const root = tempDirs.make("closeout-backoff-");
    const read = (name: string) => readFileSync(path.join(root, name), "utf8");
    writeFileSync(path.join(root, "attempt"), "0\n");
    writeFileSync(path.join(root, "sleeps"), "");
    const args = [
      "release",
      "upload",
      "v2026.9.6",
      "asset with spaces#label",
      "--repo",
      "fixture/repo",
    ];
    const script = [
      "set -euo pipefail",
      helper,
      "gh() {",
      "  local call",
      '  read -r call < "$RUNNER_TEMP/attempt"',
      "  call=$((call + 1))",
      '  printf \'%s\\n\' "$call" > "$RUNNER_TEMP/attempt"',
      '  printf \'%s\\n\' "$@" > "$RUNNER_TEMP/args-$call"',
      scenario.response,
      "}",
      'sleep() { printf \'%s\\n\' "$1" >> "$RUNNER_TEMP/sleeps"; }',
      'if gh_with_retry "$@"; then exit 0; else exit "$?"; fi',
    ].join("\n");
    const result = spawnSync(
      bash,
      ["--noprofile", "--norc", "-c", script, "closeout-backoff", ...args],
      {
        encoding: "utf8",
        timeout: 5_000,
        env: { PATH: "", RUNNER_TEMP: root },
      },
    );
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ status: scenario.status, stdout: scenario.output });
    const lines = result.stderr.split("\n").filter(Boolean);
    expect(lines.filter((line) => line.startsWith("::warning::"))).toHaveLength(
      scenario.sleeps.length,
    );
    expect(lines.filter((line) => !line.startsWith("::warning::")).join("\n")).toBe(scenario.error);
    expect(read("attempt")).toBe(String(scenario.attempts) + "\n");
    expect(read("sleeps")).toBe(scenario.sleeps.map((seconds) => String(seconds) + "\n").join(""));
    for (let call = 1; call <= scenario.attempts; call++) {
      expect(read("args-" + call)).toBe([...args, ""].join("\n"));
    }
  });

  it.each([
    ["v2026.9.6", false, ["v2026.9.6", "v2026.9.6"]],
    ["v2026.9.6-2", false, ["v2026.9.6-2", "v2026.9.6"]],
    ["v2026.9.6", true, []],
  ] as const)("scopes push closeout to %s (prerelease: %s)", (tagName, isPrerelease, downloads) => {
    const root = tempDirs.make("closeout-push-");
    mkdirSync(path.join(root, "scripts/lib"), { recursive: true });
    copyFileSync(
      "scripts/lib/release-version.mjs",
      path.join(root, "scripts/lib/release-version.mjs"),
    );
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "2026.9.6" }));
    writeFileSync(path.join(root, "github-api-backoff.sh"), helper);
    const output = path.join(root, "output");
    const resolve = workflow.jobs.resolve.steps.find(
      (step: { id?: string }) => step.id === "inputs",
    );
    const script = [
      "gh() {",
      '  case "$1 $2" in',
      '    "release list") printf \'%s\\n\' "$RELEASES" ;;',
      '    "api "*) local version="${2##*ref=v}"; printf \'{"version":"%s"}\' "${version%%-*}" | base64 ;;',
      '    "release download") printf \'%s\\n\' "$3" ;;',
      "    *) return 99 ;;",
      "  esac",
      "}",
      resolve.run,
    ].join("\n");
    const result = spawnSync(bash, ["--noprofile", "--norc", "-c", script], {
      cwd: root,
      encoding: "utf8",
      timeout: 5_000,
      env: {
        PATH: process.env.PATH,
        EVENT_NAME: "push",
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "fixture/repo",
        RUNNER_TEMP: root,
        TRIGGER_SHA: "a".repeat(40),
        RELEASES: JSON.stringify([
          { tagName: "v2026.10.1", isPrerelease: false, publishedAt: "2026-10-01T00:00:00Z" },
          { tagName, isPrerelease, publishedAt: "2026-09-06T00:00:00Z" },
        ]),
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n").filter(Boolean)).toEqual(downloads);
    expect(readFileSync(output, "utf8")).toBe("should_closeout=false\n");
  });

  it.each([
    ["merged closeout", {}],
    ["manifest replay", { REPLAY: "yes", CLOSEOUT_PR: "" }],
    ["missing PR", { CLOSEOUT_PR: "" }],
    ["raw SHA", { CLOSEOUT_PR: "a".repeat(40) }],
    ["unprotected main", { GITHUB_REF_PROTECTED: "false" }],
    ["other ref", { GITHUB_REF: "refs/heads/release" }],
    ["unmerged", { merged: false }],
    ["fork", { source: "other/openclaw" }],
    ["wrong title", { titleVersion: "2026.12.25" }],
    ["wrong branch", { branchVersion: "2026.12.25" }],
    ["wrong target", { base: "release" }],
    ["unrelated merge", { ancestor: "b".repeat(40) }],
  ] as const)("resolves initial resumed activation: %s", (name, overrides) => {
    const root = tempDirs.make("closeout-resumed-");
    const output = path.join(root, "output");
    const repo = "openclaw/openclaw";
    const sha = "8b19fc336b6c0e95d5d12304682f3f893e52fd27";
    const { merged, source, titleVersion, branchVersion, base, ancestor, ...env } = {
      merged: true,
      source: repo,
      titleVersion: "2026.12.24",
      branchVersion: "2026.12.24",
      base: "main",
      ancestor: sha,
      ...overrides,
    };
    writeFileSync(path.join(root, "github-api-backoff.sh"), helper);
    const resolve = workflow.jobs.resolve.steps.find(
      (step: { id?: string }) => step.id === "inputs",
    );
    const script = [
      "gh() {",
      '  case "$1 $2" in',
      `    "api repos/${repo}/contents/package.json?ref=v2026.12.24") echo '{"version":"2026.12.24"}' | base64 ;;`,
      `    "api repos/${repo}/pulls/236839") echo "$PR" ;;`,
      `    "api repos/${repo}/compare/${sha}...$TRIGGER_SHA?per_page=1") echo "$COMPARE" ;;`,
      '    "release download") if [[ "$*" == *stable-main-closeout* ]]; then',
      '        [[ "$REPLAY" == yes ]] || return 1',
      '        echo "$MANIFEST" > "${!#}/openclaw-2026.12.24-stable-main-closeout.json"',
      "        return 0",
      "      fi",
      '      local dir="${!#}" prefix=openclaw-2026.12.24',
      '      cd "$dir" || return 1',
      `      echo '{"releaseTag":"v2026.12.24","workflowRuns":[{"label":"Full Release Validation","id":"1"}],"releasePublishRunId":"2"}' > "$prefix-postpublish-evidence.json"`,
      `      echo '{"workflowName":"Full Release Validation","runId":"1","runAttempt":"1"}' > "$prefix-release-manifest.json"`,
      '      for file in *.json; do sha256sum "$file" > "$file.sha256"; done ;;',
      "    *) return 99 ;;",
      "  esac",
      "}",
      resolve.run,
    ].join("\n");
    const result = spawnSync(bash, ["--noprofile", "--norc", "-c", script], {
      encoding: "utf8",
      timeout: 5000,
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: root,
        GITHUB_OUTPUT: output,
        EVENT_NAME: "workflow_dispatch",
        GITHUB_REPOSITORY: repo,
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_PROTECTED: "true",
        TRIGGER_SHA: "a".repeat(40),
        MANUAL_TAG: "v2026.12.24",
        RECOVER_RESUMED_ACTIVATION: "true",
        CLOSEOUT_PR: "236839",
        ROLLBACK_DRILL_ID: "fixture",
        ROLLBACK_DRILL_DATE: "2026-12-31",
        REPLAY: "no",
        MANIFEST: JSON.stringify({
          version: 2,
          releaseTag: "v2026.12.24",
          releaseVersion: "2026.12.24",
          releaseTagSha: "c".repeat(40),
          mainSha: "d".repeat(40),
          fullReleaseValidationRunId: "1",
          fullReleaseValidationRunAttempt: "1",
          releasePublishRunId: "2",
          rollbackDrill: { id: "fixture", date: "2026-12-31" },
        }),
        PR: JSON.stringify({
          number: 236839,
          merged,
          merge_commit_sha: sha,
          title: `chore(release): close out ${titleVersion} on main`,
          base: { repo: { full_name: repo }, ref: base },
          head: { repo: { full_name: source }, ref: `release/${branchVersion}-main-closeout` },
        }),
        COMPARE: JSON.stringify({
          status: "ahead",
          base_commit: { sha },
          merge_base_commit: { sha: ancestor },
        }),
        ...env,
      },
    });
    expect(result.error).toBeUndefined();
    const valid = name === "merged closeout" || name === "manifest replay";
    expect(result.status, result.stderr).toBe(valid ? 0 : 1);
    if (valid) {
      expect(readFileSync(output, "utf8")).toContain(
        `main_ref=${name === "manifest replay" ? "d".repeat(40) : sha}\n`,
      );
    } else {
      expect(result.stderr).toMatch(
        /requires protected main|Expected a merged main closeout|not on dispatch main/,
      );
    }
  });

  it.each([0, 1, 2])("stops the actual evidence step on failed upload %s", (failedUpload) => {
    const root = tempDirs.make("closeout-upload-");
    writeFileSync(path.join(root, "github-api-backoff.sh"), helper);
    writeFileSync(path.join(root, "stable-main-closeout.json"), "closeout bytes\n");
    writeFileSync(path.join(root, "stable-main-closeout.json.sha256"), "checksum bytes\n");
    writeFileSync(path.join(root, "uploads"), "0\n");
    const attach = workflow.jobs.verify.steps.find(
      (step: { name: string }) => step.name === "Attach immutable closeout evidence",
    ).run;
    const script = [
      "gh() {",
      "  if [[ \"$2\" == download ]]; then printf 'HTTP 404: absent\\n' >&2; return 44; fi",
      "  [[ \"$1 $2\" == 'release upload' ]] || return 99",
      "  local call",
      '  read -r call < "$CLOSEOUT_DIR/uploads"',
      "  call=$((call + 1))",
      '  printf \'%s\\n\' "$call" > "$CLOSEOUT_DIR/uploads"',
      '  printf \'%s\\n\' "$@" > "$CLOSEOUT_DIR/upload-$call"',
      '  if [[ "$call" == "$FAILED_UPLOAD" ]]; then printf \'HTTP 403: upload refused\\n\' >&2; return 42; fi',
      "}",
      attach,
      "printf 'publication continued\\n'",
    ].join("\n");
    const result = spawnSync(bash, ["--noprofile", "--norc", "-c", script], {
      encoding: "utf8",
      timeout: 5_000,
      env: {
        PATH: "/usr/bin:/bin",
        RUNNER_TEMP: root,
        CLOSEOUT_DIR: root,
        RELEASE_TAG: "v2026.9.6",
        GITHUB_REPOSITORY: "fixture/repo",
        FAILED_UPLOAD: String(failedUpload),
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(failedUpload ? 42 : 0);
    expect(result.stdout.includes("publication continued")).toBe(!failedUpload);
    expect(readFileSync(path.join(root, "uploads"), "utf8")).toBe(String(failedUpload || 2) + "\n");
    for (let call = 1; call <= (failedUpload || 2); call++) {
      const asset = "openclaw-2026.9.6-stable-main-closeout.json" + (call === 2 ? ".sha256" : "");
      expect(readFileSync(path.join(root, "upload-" + call), "utf8").split("\n")).toEqual([
        "release",
        "upload",
        "v2026.9.6",
        path.join(root, "existing-" + asset, asset + "#" + asset),
        "--repo",
        "fixture/repo",
        "",
      ]);
    }
  });
});
