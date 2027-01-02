import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { describePosix, useMainRefreshFixture } from "./pr-main-refresh.test-support.js";

const fixture = useMainRefreshFixture();

describePosix("native PR main refresh boundaries", () => {
  it.each(["metadata", "fetched", "branch"] as const)(
    "rejects changed exact PR identity at %s before preparation stamps",
    (boundary) => {
      const f = fixture();
      expect(f.git(f.canonical, "rev-parse", `${f.head}^{tree}`)).toBe(
        f.git(f.canonical, "rev-parse", `${f.sameTreeHead}^{tree}`),
      );
      if (boundary === "metadata") {
        f.configure({ metadata: { ...f.metadata, headRefOid: f.sameTreeHead } });
      }
      if (boundary === "branch") {
        f.configure({ metadata: { ...f.metadata, headRefName: "renamed" } });
      }
      if (boundary === "fetched") {
        f.configure({ wrongPrAcquisition: true });
      }
      const result = f.run("prepare-run");
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(
        boundary === "branch" ? "PR head branch changed" : "PR head changed",
      );
      expect(existsSync(join(f.local, "prep-context.env"))).toBe(false);
      expect(existsSync(join(f.local, "prep.env"))).toBe(false);
      expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
      expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
      expect(f.events().some((e) => e.kind === "hosted-gate")).toBe(false);
    },
  );

  it.each([false, true])(
    "refreshes after CI and required checks with strict drift=%s",
    (strict) => {
      const f = fixture();
      f.seedPreparedMerge();
      writeFileSync(join(f.local, "gates.env"), "GATES_MODE=full\n");
      f.configure({ moveAtCi: true });
      if (strict) {
        f.env.OPENCLAW_PR_STRICT_DRIFT = "1";
      }
      const before = f.events().length;
      const result = f.run("merge-verify");
      expect(result.status, result.stdout + result.stderr).toBe(strict ? 1 : 0);
      expect(result.stdout).toContain(
        strict
          ? "Merge verify failed: mainline drift is relevant to this PR. Integrate the latest origin/main into the PR branch, push it, then review and prepare the new head for PR #42."
          : "WARNING — mainline drift",
      );
      const events = f.events().slice(before);
      expect(events.filter((e) => e.kind === "fetched").map((e) => e.sha)).toEqual([
        f.main,
        f.movedMain,
      ]);
      const checks = events.findIndex((e) => e.kind === "required-checks");
      expect(events.findIndex((e) => e.kind === "ci-completed")).toBeLessThan(checks);
      expect(events.findLastIndex((e) => e.kind === "main-fetch")).toBeGreaterThan(checks);
    },
  );

  it.each([
    {
      name: "exact punctuation and case overlaps",
      preparedPaths: ["src/A-file.ts", "src/a_file.ts", "src/Mixed.Case.ts"],
      mainPaths: ["src/A-file.ts", "src/a_file.ts", "src/Mixed.Case.ts"],
      overlaps: ["src/A-file.ts", "src/Mixed.Case.ts", "src/a_file.ts"],
    },
    {
      name: "case-only nonmatches",
      preparedPaths: ["src/Case-file.ts"],
      mainPaths: ["src/case-file.ts"],
      overlaps: [],
    },
  ])(
    "evaluates $name in C locale without changing its caller",
    ({ preparedPaths, mainPaths, overlaps }) => {
      const f = fixture();
      const commitPaths = (base: string, paths: string[], label: string) => {
        f.git(f.canonical, "checkout", "--detach", base);
        for (const path of paths) {
          writeFileSync(join(f.canonical, path), `${label}\n`);
        }
        f.git(f.canonical, "add", "--", ...paths);
        f.git(f.canonical, "commit", "-qm", label);
        return f.git(f.canonical, "rev-parse", "HEAD");
      };
      const preparedHead = commitPaths(f.head, preparedPaths, "test: prepared paths");
      const incomingMain = commitPaths(f.main, mainPaths, "test: incoming paths");
      f.git(
        f.canonical,
        "push",
        "origin",
        `${preparedHead}:refs/heads/topic`,
        `${preparedHead}:refs/pull/42/head`,
        `${incomingMain}:refs/heads/main`,
      );
      f.git(f.canonical, "checkout", "--detach", f.main);
      f.git(f.worktree, "checkout", "--detach", preparedHead);
      f.configure({ metadata: { ...f.metadata, headRefOid: preparedHead } });
      for (const artifact of ["pr-meta.json", "pr-meta.env", "review.json", "review.md"]) {
        const path = join(f.local, artifact);
        writeFileSync(path, readFileSync(path, "utf8").replaceAll(f.head, preparedHead));
      }
      const prepared = f.run("prepare-run");
      expect(prepared.status, prepared.stdout + prepared.stderr).toBe(0);
      const trace = join(f.root, "drift-locales.log");
      f.env.LC_ALL = "en_US.UTF-8";
      f.env.DRIFT_LOCALE_TRACE = trace;
      for (const command of ["sort", "comm"]) {
        const realCommand = `DRIFT_REAL_${command.toUpperCase()}`;
        f.env[realCommand] = execFileSync("which", [command], { encoding: "utf8" }).trim();
        writeFileSync(
          join(f.root, "bin", command),
          `#!/bin/sh
if [ "\${DRIFT_LOCALE_PROBE:-}" = 1 ]; then
printf '%s\\t%s\\n' '${command}' "\${LC_ALL:-}" >> "$DRIFT_LOCALE_TRACE"
fi
LC_ALL=C exec "$${realCommand}" "$@"
`,
          { mode: 0o755 },
        );
      }
      const result = f.shell(`
eval "$(declare -f mainline_drift_requires_sync | sed '1s/mainline_drift_requires_sync/evaluate_actual_drift/')"
mainline_drift_requires_sync() {
  local DRIFT_LOCALE_PROBE=1
  export DRIFT_LOCALE_PROBE
  evaluate_actual_drift "$@"
}
merge_verify 42 '{"replacementHead":"","autoMergeRequested":false,"observation":null,"qualifiedRefusal":false}' || exit 1
printf 'caller-locale=%s\\n' "$LC_ALL"
`);
      const output = result.stdout + result.stderr;
      expect(result.status, output).toBe(0);
      expect(output).toContain("caller-locale=en_US.UTF-8\n");
      expect(output).not.toContain("Mainline files touching merge-critical infrastructure");
      if (overlaps.length > 0) {
        expect(output).toContain(
          `Mainline files overlapping prepared files (${overlaps.length}):\n${overlaps.map((path) => `  - ${path}`).join("\n")}\n`,
        );
        expect(output).toContain("WARNING — mainline drift");
      } else {
        expect(output).not.toContain("Mainline files overlapping prepared files");
        expect(output).toContain("because behind-main drift is unrelated");
      }
      expect(existsSync(join(f.local, "merge-output.log"))).toBe(false);
      expect(f.events().some((event) => event.kind === "gh" && event.args?.includes("merge"))).toBe(
        false,
      );
      expect(
        f.git(
          f.canonical,
          "for-each-ref",
          "--format=%(refname)",
          "refs/openclaw/pr-merge-outcomes/42",
        ),
      ).toBe("");
      expect(f.git(f.origin, "rev-parse", "refs/heads/main")).toBe(incomingMain);
      expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual([
        "sort\tC",
        "sort\tC",
        "comm\tC",
      ]);
    },
  );

  it.each([
    { name: "main rename", renamedSide: "main", source: "src/rename-source.ts", critical: false },
    {
      name: "prepared rename",
      renamedSide: "prepared",
      source: "src/rename-source.ts",
      critical: false,
    },
    {
      name: "renamed critical source",
      renamedSide: "main",
      source: "scripts/rename-source.ts",
      critical: true,
    },
  ])("detects relevant drift from the old path of a $name", ({ renamedSide, source, critical }) => {
    const f = fixture();
    f.git(f.canonical, "config", "diff.renames", "true");
    f.git(f.canonical, "checkout", "--detach", f.main);
    writeFileSync(join(f.canonical, source), "export const source = true;\n");
    f.git(f.canonical, "add", "--", source);
    f.git(f.canonical, "commit", "-qm", "test: rename source");
    const base = f.git(f.canonical, "rev-parse", "HEAD");
    f.git(f.canonical, "mv", source, "src/rename-target.ts");
    f.git(f.canonical, "commit", "-qm", "test: rename path");
    const renamed = f.git(f.canonical, "rev-parse", "HEAD");
    f.git(f.canonical, "checkout", "--detach", base);
    const editedPath = critical ? "src/unrelated.ts" : source;
    writeFileSync(join(f.canonical, editedPath), "export const source = false;\n");
    f.git(f.canonical, "add", "--", editedPath);
    f.git(f.canonical, "commit", "-qm", "test: edit path");
    const edited = f.git(f.canonical, "rev-parse", "HEAD");
    const main = renamedSide === "main" ? renamed : edited;
    const prepared = renamedSide === "prepared" ? renamed : edited;

    const result = f.shell(`mainline_drift_requires_sync ${base} ${prepared} ${main}`);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(
      critical
        ? "Mainline files touching merge-critical infrastructure (1):"
        : "Mainline files overlapping prepared files (1):",
    );
    expect(result.stdout).toContain(`  - ${source}\n`);
  });

  it("counts each drift list once and limits each preview to twelve paths", () => {
    const f = fixture();
    f.git(f.canonical, "checkout", "--detach", f.movedMain);
    const paths = Array.from({ length: 13 }, (_, i) => `scripts/drift-${10 + i}.sh`);
    for (const path of paths) {
      writeFileSync(join(f.canonical, path), "");
    }
    f.git(f.canonical, "add", "--", ...paths);
    f.git(f.canonical, "commit", "-qm", "test: drift across scripts");

    const result = f.shell(`
wc() { printf x >>drift-counts; command wc "$@"; }
mainline_drift_requires_sync ${f.main} ${f.head} HEAD
`);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.trimEnd().split("\n")).toEqual([
      "Mainline files overlapping prepared files (1):",
      "  - src/subject.ts",
      "Mainline files touching merge-critical infrastructure (13):",
      ...paths.slice(0, 12).map((path) => `  - ${path}`),
      "  ... +1 more",
      "Mainline drift relevance: relevant input changes found.",
    ]);
    expect(readFileSync(join(f.canonical, "drift-counts"))).toHaveLength(3);
  });

  it.each([
    [
      "commit read",
      'pr_git() { if [ "${DRIFT_FAULT_ACTIVE:-}" = 1 ] && [ "$1" = cat-file ]; then return 1; fi; command git "$@"; }',
    ],
    [
      "scratch allocation",
      'mktemp() { [ "${DRIFT_FAULT_ACTIVE:-}" != 1 ] || return 1; command mktemp "$@"; }',
    ],
    [
      "mainline diff",
      'pr_git() { if [ "${DRIFT_FAULT_ACTIVE:-}" = 1 ] && [ "$1" = diff ] && [[ "$4" = *"$PR_MAIN_SHA" ]]; then return 1; fi; command git "$@"; }',
    ],
    [
      "prepared diff",
      'pr_git() { if [ "${DRIFT_FAULT_ACTIVE:-}" = 1 ] && [ "$1" = diff ] && [[ "$4" = *"$PREP_HEAD_SHA" ]]; then return 1; fi; command git "$@"; }',
    ],
    [
      "overlap read",
      'comm() { [ "${DRIFT_FAULT_ACTIVE:-}" != 1 ] || return 1; command comm "$@"; }',
    ],
    [
      "critical file write",
      'is_mainline_drift_critical_path_for_merge() { rm -f "$critical_file"; mkdir "$critical_file"; return 0; }',
    ],
    ["path read", 'read() { [ "${DRIFT_FAULT_ACTIVE:-}" != 1 ] || return 1; builtin read "$@"; }'],
    ["count read", 'wc() { [ "${DRIFT_FAULT_ACTIVE:-}" != 1 ] || return 1; command wc "$@"; }'],
    [
      "diagnostic read",
      'sed() { if [ "${DRIFT_FAULT_ACTIVE:-}" = 1 ] && [ "$1" = -n ]; then return 1; fi; command sed "$@"; }',
    ],
  ])("rejects drift %s failure before merge intent or dispatch", (faultName, fault) => {
    const f = fixture();
    f.seedPreparedMerge();
    f.configure({ moveAtChecks: true });
    if (faultName === "commit read") {
      f.env.OPENCLAW_PR_STRICT_DRIFT = "1";
    }
    const result = f.shell(`
eval "$(declare -f mainline_drift_requires_sync | sed '1s/mainline_drift_requires_sync/evaluate_actual_drift/')"
mainline_drift_requires_sync() {
  local DRIFT_FAULT_ACTIVE=1
  evaluate_actual_drift "$@"
}
${fault}
# Stop an unfixed verifier before it could create even a synthetic merge intent.
prepare_squash_merge_body() { echo UNEXPECTED_AFTER_VERIFY >&2; return 99; }
merge_run 42 || exit 1
`);
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(result.stderr, output).toContain("unable to evaluate mainline drift");
    expect(output).not.toContain("UNEXPECTED_AFTER_VERIFY");
    expect(output).not.toContain("because behind-main drift is unrelated");
    expect(existsSync(join(f.local, "merge-output.log"))).toBe(false);
    expect(
      f.events().some((e) => e.kind === "gh" && e.args?.[0] === "pr" && e.args[1] === "merge"),
    ).toBe(false);
    expect(
      f.git(
        f.canonical,
        "for-each-ref",
        "--format=%(refname)",
        "refs/openclaw/pr-merge-outcomes/42",
      ),
    ).toBe("");
    expect(f.git(f.origin, "rev-parse", "refs/heads/main")).toBe(f.movedMain);
    expect(readdirSync(f.root).filter((name) => name.startsWith("openclaw-pr-drift."))).toEqual([]);
  });

  it.each([false, true])("retains successful unrelated drift results (files=%s)", (hasFiles) => {
    const f = fixture();
    const result = f.shell(
      `PR_MAIN_SHA=${hasFiles ? f.movedMain : f.main}
if mainline_drift_requires_sync ${f.main} ${f.main}; then
  exit 99
else
  test "$?" -eq 1
fi`,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(hasFiles ? "no overlap" : "no mainline changes");
    expect(readdirSync(f.root).filter((name) => name.startsWith("openclaw-pr-drift."))).toEqual([]);
  });

  it("rejects a moved prepared branch without consuming CI proof", () => {
    const f = fixture();
    f.seedPreparedMerge();
    const stamp = readFileSync(join(f.local, "prep.env"), "utf8");
    f.git(f.worktree, "update-ref", "refs/heads/pr-42-prep", f.sameTreeHead);
    const result = f.run("merge-verify");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Local prep branch moved after prepare-push");
    expect(readFileSync(join(f.local, "prep.env"), "utf8")).toBe(stamp);
    expect(f.events().some((e) => e.kind === "ci-completed")).toBe(false);
  });

  it("invalidates a previous snapshot when the next checkpoint fails", () => {
    const f = fixture();
    f.configure({ failFetchAt: 2 });
    const result = f.shell(
      'enter_worktree 42 false\nif refresh_main_snapshot; then exit 99; fi\nprintf "snapshot=%s\\n" "$PR_MAIN_SHA"',
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("snapshot=\n");
    expect(f.events().filter((e) => e.kind === "fetched")).toHaveLength(1);
  });

  it("stops native merge when both writer quotas are exhausted before fetch or dispatch and releases its lock", () => {
    const f = fixture();
    f.configure({ writerRateLimited: true });
    const result = f.run("merge-run");
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("GitHub API request failed (resource=graphql)");
    expect(result.stderr).toContain("original response: HTTP 403");
    expect(result.stderr).toContain("resource=graphql; remaining=0; limit=unknown; reset=unknown");
    expect(result.stderr).not.toContain("Supplemental quota probe");
    expect(f.events().some((e) => e.kind === "main-fetch")).toBe(false);
    const ghCalls = f.events().filter((e) => e.kind === "gh");
    expect(ghCalls.some((e) => e.args?.includes("merge"))).toBe(false);
    expect(ghCalls.some((e) => e.args?.[0] === "workflow")).toBe(false);
    expect(f.git(f.origin, "rev-parse", "refs/heads/main")).toBe(f.main);
    expect(f.git(f.canonical, "for-each-ref", "--format=%(refname)", "refs/openclaw")).toBe("");
  });

  it.each([
    { command: "enter_worktree 42 false", failAuth: false },
    { command: "review_guard 42", failAuth: false },
    { command: "review_validate_artifacts 42", failAuth: false },
    { command: "review_validate_artifacts 42", failAuth: true },
  ])(
    "propagates failed refresh through $command in an OR-list (auth=$failAuth)",
    ({ command, failAuth }) => {
      const f = fixture();
      f.configure({ failFetch: !failAuth, failAuth });
      const result = f.shell(`${command} || exit 1\necho UNEXPECTED_SUCCESS`);
      expect(result.stderr).toContain(
        failAuth ? "GitHub API preflight failed" : "injected main fetch failure",
      );
      if (failAuth) {
        expect(result.status).toBe(1);
        expect(f.events().some((e) => e.kind === "main-fetch")).toBe(false);
      } else {
        expect(result.status, result.stdout + result.stderr).not.toBe(0);
      }
      expect(result.stdout).not.toContain("UNEXPECTED_SUCCESS");
      expect(result.stdout).not.toContain("review artifacts validated");
      expect(existsSync(join(f.local, "prep.env"))).toBe(false);
    },
  );
});
