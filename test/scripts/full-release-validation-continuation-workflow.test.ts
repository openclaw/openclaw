import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { releaseChildDispatchInputs } from "../../scripts/lib/full-release-child-request.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  readWorkflowOutputs,
  runWorkflowShellScript,
  writeExecutable,
} from "./ci-workflow.test-support.js";

const source = readFileSync(".github/workflows/full-release-validation.yml", "utf8");
const workflow = parse(source) as {
  env: Record<string, string>;
  jobs: Record<
    string,
    {
      if?: string;
      uses?: string;
      outputs?: Record<string, string>;
      secrets?: Record<string, string>;
      env?: Record<string, string>;
      with?: Record<string, unknown>;
      needs?: string[];
      steps: Array<Record<string, unknown>>;
    }
  >;
  on: { workflow_dispatch: { inputs: Record<string, unknown> } };
};
const watcher = parse(
  readFileSync(".github/workflows/full-release-state-watcher.yml", "utf8"),
) as typeof workflow;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const allSteps = [...Object.values(workflow.jobs), workflowJob("watch")].flatMap(
  ({ steps }) => steps ?? [],
);

function workflowJob(name: string) {
  const job = name === "watch" ? watcher.jobs.watch : workflow.jobs[name];
  assert(job, `missing workflow job: ${name}`);
  return job;
}

function step(job: string, name: string) {
  const match = workflowJob(job).steps?.find((entry) => entry.name === name);
  assert(match, `missing workflow step: ${job}/${name}`);
  return match;
}

it("binds both release callers to the admitted GitHub-hosted watcher", () => {
  const revision = "7c2b81b8648c4e02ec43948874c645330c112c9e";
  expect(workflow.jobs).not.toHaveProperty("boat_release_runners");
  expect(workflow.jobs).not.toHaveProperty("cleanup_boat_release_runners");
  for (const name of ["release_decision", "diagnostic_drain"]) {
    const caller = workflowJob(name);
    expect(caller.needs).toEqual([
      "resolve_target",
      "prepare_npm_package",
      "npm_preflight_first",
      "qualify_npm_package",
      "prepare_plugin_npm",
      "prepare_docker_release",
      "release_execution_plan",
    ]);
    expect(caller.if).toBe("always()");
    const selector = workflowJob("resolve_target").outputs?.hosted_watchers;
    const label = caller.with?.runner_label;
    assert(selector && typeof label === "string" && caller.secrets);
    const secrets = { BOAT_API_KEY: "key", BOAT_RUNNER_APP_PRIVATE_KEY: "private" };
    expect(Object.keys(caller.secrets)).toEqual(Object.keys(secrets));
    const temporaryRef = "refs/heads/release-ci/aaaaaaaaaaaa-12345678901234567890123456789012";
    const stable = ["release/2026.12.24", "stable", "2026.12.24", "b"] as const;
    const stable25 = ["release/2026.12.25", "stable", "2026.12.25", "b"] as const;
    const stable26 = ["release/2026.12.26", "stable", "2026.12.26", "b"] as const;
    const stable27 = ["release/2026.12.27", "stable", "2026.12.27", "b"] as const;
    for (const [ref, profile, version, sha, hosted, overrides = {}] of [
      ["release/2026.12.24", "beta", "2026.12.24-beta.2", "a", true],
      ["refs/heads/release/2026.12.24", "beta", "2026.12.24-beta.2", "a", true],
      ["release/2026.12.21", "beta", "2026.12.24-beta.2", "a", false],
      ["release/2026.12.24", "stable", "2026.12.24-beta.2", "a", false],
      ["release/2026.12.24", "beta", "2026.12.24-beta.1", "a", false],
      ["release/2026.12.24", "beta", "2026.12.24-beta.3", "a", true],
      ["refs/heads/release/2026.12.24", "beta", "2026.12.24-beta.3", "a", true],
      ["release/2026.12.21", "beta", "2026.12.24-beta.3", "a", false],
      ["release/2026.12.24", "stable", "2026.12.24-beta.3", "a", false],
      ["release/2026.12.24", "beta", "2026.12.24-beta.3", "b", false],
      ["release/2026.12.24", "beta", "2026.12.24-beta.4", "a", false],
      ["release/2026.12.24", "beta", "2026.12.24-beta.2", "b", false],
      [...stable, true],
      ["refs/heads/release/2026.12.24", "stable", "2026.12.24", "a", true, { expected: "a" }],
      ["release/2026.12.23", "stable", "2026.12.24", "b", false],
      ["release/2026.12.24", "beta", "2026.12.24", "a", false],
      ["release/2026.12.24", "stable", "2026.12.25", "b", false],
      ["release/2026.12.25", "stable", "2026.12.24", "b", false],
      ["release/2026.12.25", "beta", "2026.12.24-beta.3", "a", false],
      ["release/2026.12.25", "beta", "2026.12.25", "a", false],
      ["release/2026.12.26", "stable", "2026.12.25", "b", false],
      [...stable25, true],
      ["refs/heads/release/2026.12.25", "stable", "2026.12.25", "a", true, { expected: "a" }],
      [...stable25, false, { expected: "" }],
      [...stable25, false, { repository: "other/openclaw" }],
      [...stable25, false, { event: "push" }],
      [...stable25, false, { workflowRef: "refs/heads/main", trustedRef: "refs/heads/main" }],
      [...stable25, false, { expected: "c" }],
      [...stable25, false, { admission: "" }],
      [...stable25, false, { outcome: "failure" }],
      [...stable25, false, { trustedSha: "c" }],
      [...stable25, false, { trustedRef: `${temporaryRef}0` }],
      ["release/2026.12.25", "stable", "2026.12.26", "b", false],
      ["release/2026.12.26", "beta", "2026.12.24-beta.3", "a", false],
      ["release/2026.12.26", "beta", "2026.12.26", "a", false],
      ["release/2026.12.26", "stable", "2026.12.26-beta.1", "b", false],
      ["release/2026.12.26", "stable", "2026.12.27", "b", false],
      ["release/2026.12.27", "stable", "2026.12.26", "b", false],
      ["release/2026.12.27", "beta", "2026.12.27", "b", false],
      ["release/2026.12.27", "full", "2026.12.27", "b", false],
      ["release/2026.12.27", "stable", "2026.12.27-beta.1", "b", false],
      ["release/2026.12.28", "stable", "2026.12.28", "b", false],
      [...stable26, true],
      ["refs/heads/release/2026.12.26", "stable", "2026.12.26", "a", true, { expected: "a" }],
      [...stable26, false, { expected: "" }],
      [...stable26, false, { repository: "other/openclaw" }],
      [...stable26, false, { event: "push" }],
      [...stable26, false, { workflowRef: "refs/heads/main", trustedRef: "refs/heads/main" }],
      [...stable26, false, { expected: "c" }],
      [...stable26, false, { admission: "" }],
      [...stable26, false, { outcome: "failure" }],
      [...stable26, false, { trustedSha: "c" }],
      [...stable26, false, { trustedRef: `${temporaryRef}0` }],
      [...stable27, true],
      ["refs/heads/release/2026.12.27", "stable", "2026.12.27", "a", true, { expected: "a" }],
      [...stable27, false, { expected: "" }],
      [...stable27, false, { repository: "other/openclaw" }],
      [...stable27, false, { event: "push" }],
      [...stable27, false, { workflowRef: "refs/heads/main", trustedRef: "refs/heads/main" }],
      [...stable27, false, { expected: "c" }],
      [...stable27, false, { admission: "" }],
      [...stable27, false, { outcome: "failure" }],
      [...stable27, false, { trustedSha: "c" }],
      [...stable27, false, { trustedRef: `${temporaryRef}0` }],
      [...stable, false, { repository: "other/openclaw" }],
      [...stable, false, { event: "push" }],
      [...stable, false, { workflowRef: "refs/heads/main", trustedRef: "refs/heads/main" }],
      [...stable, false, { expected: "c" }],
      [...stable, false, { admission: "" }],
      [...stable, false, { outcome: "failure" }],
      [...stable, false, { trustedSha: "c" }],
      [...stable, false, { trustedRef: `${temporaryRef}0` }],
    ] as const) {
      const options: Record<string, string | undefined> = overrides;
      const selected = runInNewContext(selector.slice(3, -2), {
        github: {
          repository: options.repository ?? "openclaw/openclaw",
          event_name: options.event ?? "workflow_dispatch",
          ref: options.workflowRef ?? temporaryRef,
          sha: "a",
        },
        startsWith: (value: string, prefix: string) => value.startsWith(prefix),
        fromJSON: JSON.parse,
        inputs: {
          target_context_ref: ref,
          release_profile: profile,
          expected_sha: options.expected ?? "b",
        },
        steps: {
          resolve: { outputs: { sha } },
          publication_dispatch: {
            outputs: { qualification_admission_json: options.admission ?? "{}" },
          },
          tooling_identity: {
            outcome: options.outcome ?? "success",
            outputs: {
              json: JSON.stringify({
                sha: options.trustedSha ?? "a",
                fullRef: options.trustedRef ?? temporaryRef,
              }),
            },
          },
          release_inputs: { outputs: { target_version: version } },
        },
      });
      expect(selected).toBe(hosted);
      const needs = { resolve_target: { outputs: { hosted_watchers: String(selected) } } };
      expect(runInNewContext(label.slice(3, -2), { needs })).toBe(hosted ? "ubuntu-24.04" : "boat");
      for (const [key, expression] of Object.entries(caller.secrets)) {
        expect(runInNewContext(expression.slice(3, -2), { needs, secrets })).toBe(
          hosted ? "" : secrets[key as keyof typeof secrets],
        );
      }
    }
    const admission = caller.with?.source_admitted;
    assert(typeof admission === "string");
    for (const result of ["success", "failure", "cancelled", "skipped"]) {
      expect(
        runInNewContext(admission.replace(/^\$\{\{|\}\}$/gu, ""), {
          needs: { resolve_target: { result } },
        }),
      ).toBe(result === "success");
    }
    expect(caller.uses).toBe(
      "openclaw/openclaw/.github/workflows/full-release-state-watcher.yml@" + revision,
    );
  }
  const selectedSource = readFileSync(
    "test/scripts/fixtures/full-release-state-watcher-7c2b81b.yml",
    "utf8",
  );
  expect(createHash("sha256").update(selectedSource).digest("hex")).toBe(
    "19fcfe65a663cf9868617709901862a2cb5552b446ccbc6a18db60476eef0782",
  );
  const selected = parse(selectedSource);
  expect(Object.keys(selected.jobs)).toEqual(["provision", "watch", "startup", "cleanup"]);
  expect(selected.jobs.watch["runs-on"]).toContain("vars.BOAT_RELEASE_RUNNER_GROUP");
  expect(selected.jobs.watch["runs-on"]).toContain("inputs.runner_label == 'ubuntu-24.04'");
  expect(selected.jobs.watch["runs-on"]).toContain("needs.provision.outputs.label");
  expect(selected.jobs.watch.needs).toEqual(["provision"]);
  expect(selected.jobs.cleanup.needs).toEqual(["provision", "watch"]);
  expect(selected.jobs.watch["timeout-minutes"]).toBe(720);
  expect(selected.jobs.watch.env.OPENCLAW_RELEASE_WAIVERS_PATH).toBe(
    "${{ github.workspace }}/scripts/lib/release-validation-waivers.json",
  );
  expect(
    selected.jobs.watch.steps.find(
      (entry: { name: string }) => entry.name === "Checkout release state tooling",
    ).if,
  ).toBeUndefined();
});

it("runs release tooling only from the trusted revision without persisted credentials", () => {
  const tooling = allSteps.filter((entry) =>
    /^Checkout (?:trusted workflow|.*tooling|release state verifier)/u.test(String(entry.name)),
  );
  expect(tooling.length).toBeGreaterThan(0);
  for (const entry of tooling) {
    const checkout = entry.with as Record<string, unknown>;
    const ref =
      entry.name === "Checkout publisher tooling"
        ? "${{ env.PUBLISHER_SHA }}"
        : "${{ github.sha }}";
    expect(checkout).toMatchObject({ ref, "persist-credentials": false });
    const sparseCheckout = checkout["sparse-checkout"];
    if (sparseCheckout !== undefined && entry.name !== "Checkout release state verifier") {
      assert(typeof sparseCheckout === "string");
      expect(sparseCheckout.split(/\s+/u).map((path) => path.replace(/^\/|\/$/gu, ""))).toContain(
        "scripts",
      );
    }
  }
  expect(step("resolve_target", "Checkout trusted workflow helper").with).toMatchObject({
    "sparse-checkout-cone-mode": false,
    "sparse-checkout": expect.stringContaining("/extensions/*/package.json"),
  });
  const verifier = "Checkout admitted qualification verifier";
  const full = step("evidence_reuse", verifier);
  expect(full.with).not.toHaveProperty("sparse-checkout");
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (job.steps?.some((entry) => entry.name === "Checkout child waiver and reuse tooling")) {
      const child = step(name, verifier);
      expect(child, name).toMatchObject({ if: full.if, with: full.with });
      expect(child.with, name).toHaveProperty("sparse-checkout", "scripts");
    }
  }
  const targets = allSteps.filter((entry) => String(entry.name).startsWith("Checkout target"));
  expect(targets.length).toBeGreaterThan(0);
  for (const entry of targets) {
    const checkout = entry.with as Record<string, unknown>;
    expect(checkout.path).not.toBe("workflow");
    expect(String(checkout["sparse-checkout"]).split(/\s+/u)).not.toContain("scripts");
  }
});

it("checks out both trusted reuse helpers before dispatching plugin npm preflight", () => {
  const job = workflowJob("prepare_plugin_npm");
  const dispatch = step("prepare_plugin_npm", "Dispatch exact plugin npm artifact preflight");
  expect(job.steps.slice(0, job.steps.indexOf(dispatch)).map((entry) => entry.name)).toEqual([
    "Retain original plugin npm artifact descriptor",
    "Checkout child waiver and reuse tooling",
    "Checkout admitted qualification verifier",
    "Setup child waiver and reuse runtime",
  ]);
});

it("scans with publisher tooling while the plugin npm preflight child runs", () => {
  const job = workflow.jobs.prepare_plugin_npm;
  const names = job?.steps.map((entry) => entry.name) ?? [];
  const from = names.indexOf("Dispatch exact plugin npm artifact preflight") + 1;
  const scan = job?.steps.slice(
    from,
    names.indexOf("Resolve and seal exact plugin npm artifact descriptor"),
  );
  expect(scan?.map((entry) => entry.if)).toEqual(
    Array(5).fill(
      "env.PUBLISHER_SHA != '' && env.PUBLISHER_SHA != github.sha && env.PUBLICATION_ROUTE == 'normal'",
    ),
  );
  expect(job?.env?.PUBLISHER_SHA).toContain(".qualificationAdmission.workflowSha");
  expect(scan?.at(-1)?.run).toMatch(
    /tsx \.release-tooling\/scripts\/plugin-npm-release-plan\.ts[\s\S]*tsx \.release-tooling\/scripts\/check-plugin-npm-security-scan\.mts \\\n\s+--tooling-root \.release-tooling/u,
  );
});

describe("plugin npm preflight evidence", () => {
  function resolveDescriptor(mode: string) {
    const cwd = tempDirs.make("plugin-npm-evidence-");
    const output = join(cwd, "output");
    const target = "a".repeat(40);
    const parent = "b".repeat(40);
    const title = `Plugin NPM Artifact Preflight [beta] ${target} (dispatch)`;
    const run = {
      repository: { full_name: "owner/repo" },
      event: "workflow_dispatch",
      head_branch: "main",
      head_sha: mode === "mismatch" ? target : parent,
      display_title: title,
      run_attempt: 2,
      status: "completed",
      conclusion: mode === "failed" ? "failure" : "success",
    };
    const artifact = {
      id: 91,
      name: `plugin-npm-prepared-${target}-42-2`,
      digest: "sha256:" + "d".repeat(64),
      size_in_bytes: 123,
      expired: false,
    };
    writeFileSync(
      join(cwd, "lookup"),
      JSON.stringify({ workflow_runs: [{ display_title: title, id: 42 }] }),
    );
    writeFileSync(join(cwd, "poll"), JSON.stringify(run));
    writeFileSync(
      join(cwd, "list"),
      JSON.stringify({
        artifacts: mode === "ambiguous" ? [artifact, { ...artifact, id: 92 }] : [artifact],
      }),
    );
    writeExecutable(join(cwd, "timeout"), [
      "#!/bin/sh",
      '[ "$1" -gt 0 ] && [ "$1" -le 8400 ] || exit 2',
      'if [ "$MODE" = deadline ] && [ -s calls ]; then echo timeout >> calls; exit 124; fi',
      "shift",
      'exec "$@"',
    ]);
    writeExecutable(join(cwd, "sleep"), ["#!/bin/sh", 'echo "sleep $1" >> calls']);
    writeExecutable(join(cwd, "gh"), [
      "#!/bin/sh",
      '[ "$1" = api ] || exit 2',
      "shift",
      'if [ "$1" = -X ] && [ "$2" = GET ]; then shift 2; fi',
      'case "$*" in',
      '  "--paginate repos/owner/repo/actions/workflows/plugin-npm-release.yml/runs?event=workflow_dispatch&branch=main&per_page=100") page=lookup ;;',
      '  "repos/owner/repo/actions/runs/42") page=poll ;;',
      '  "--paginate repos/owner/repo/actions/runs/42/artifacts?per_page=100") page=list ;;',
      "  *) exit 2 ;;",
      "esac",
      'echo "$page" >> calls',
      'if [ "$MODE:$page" = denied:poll ]; then echo "HTTP 403" >&2; exit 1; fi',
      'if [ "$MODE" = outage ] || { [ "$MODE" = recover ] && [ ! -e "$page.seen" ]; }; then',
      '  touch "$page.seen"',
      '  echo "incomplete page"',
      '  if [ "$page" = poll ]; then echo "dial tcp api.github.com:443: i/o timeout" >&2; else echo "HTTP 502" >&2; fi',
      "  exit 1",
      "fi",
      'if [ "$page" = list ]; then echo \'{"artifacts":[]}\'; fi',
      'cat "$page"',
    ]);
    const script = step(
      "prepare_plugin_npm",
      "Resolve and seal exact plugin npm artifact descriptor",
    ).run;
    assert(typeof script === "string");
    const result = runWorkflowShellScript(script, {
      cwd,
      linuxWorkflow: true,
      env: {
        PATH: `${cwd}:${process.env.PATH}`,
        MODE: mode,
        GITHUB_OUTPUT: output,
        GITHUB_RUN_ID: "101",
        GITHUB_REPOSITORY: "owner/repo",
        CHILD_WORKFLOW_REF: "main",
        PARENT_WORKFLOW_SHA: parent,
        TARGET_SHA: target,
        NPM_DIST_TAG: "beta",
        DISPATCH_ID: "dispatch",
        DISPATCH_RUN_ID: mode === "recover" ? "" : "42",
        GH_TRANSIENT_SERVER_OR_NETWORK_PATTERN: workflow.env.GH_TRANSIENT_SERVER_OR_NETWORK_PATTERN,
      },
    });
    return {
      status: result.status,
      stderr: result.stderr,
      calls: readFileSync(join(cwd, "calls"), "utf8").trim().split("\n"),
      outputs: readWorkflowOutputs(output),
    };
  }

  it("retries interrupted reads without combining partial pages or dispatching another run", () => {
    const { status, calls, outputs } = resolveDescriptor("recover");
    expect(status).toBe(0);
    expect(calls).toEqual([
      "lookup",
      "sleep 10",
      "lookup",
      "poll",
      "sleep 10",
      "poll",
      "list",
      "sleep 10",
      "list",
    ]);
    expect(outputs).toMatchObject({ run_id: "42", run_attempt: "2" });
    assert(outputs.descriptor_json);
    expect(JSON.parse(outputs.descriptor_json)).toMatchObject({
      runId: 42,
      runAttempt: 2,
      artifactId: 91,
    });
  });

  it("explains a silent artifact read timeout without retrying or sealing a descriptor", () => {
    const result = resolveDescriptor("deadline");
    expect(result.status).toBe(124);
    expect(result.calls).toEqual(["poll", "timeout"]);
    expect(result.stderr).toContain("artifact list for run 42 exceeded the FRV deadline");
    expect(result.stderr).toContain("pnpm frv status --run 101 --json");
    expect(result.stderr).toContain("pnpm frv continue --failed --dry-run --run 101");
    expect(result.outputs).toEqual({});
  });

  it.each([
    ["denied", ["poll"]],
    ["outage", ["poll", "sleep 10", "poll", "sleep 20", "poll"]],
    ["mismatch", ["poll"]],
    ["failed", ["poll"]],
    ["ambiguous", ["poll", "list"]],
  ] as const)("refuses %s without sealing a descriptor", (mode, calls) => {
    const result = resolveDescriptor(mode);
    expect(result.status).toBeGreaterThan(0);
    expect(result.calls).toEqual(calls);
    expect(result.outputs).toEqual({});
  });
});

it.each(["beta", "stable", "full"])(
  "dispatches the release QA performance contract for %s",
  (profile) => {
    const dispatch = allSteps.find((entry) =>
      String(entry.run).includes("dispatch_child openclaw-performance.yml"),
    );
    assert(typeof dispatch?.run === "string");
    const block = dispatch.run.match(/^ {2}performance\)\n([\s\S]*?)^ {4};;$/mu)?.[1];
    assert(block, "missing performance dispatch branch");
    const root = tempDirs.make("release-qa-performance-");
    const output = execFileSync(
      "bash",
      ["-euc", 'dispatch_child() { printf "%s\\n" "$@"; };\n' + block],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          TARGET_SHA: "b".repeat(40),
          RELEASE_PROFILE: profile,
          GITHUB_RUN_ID: "77",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_STEP_SUMMARY: join(root, "summary"),
        },
      },
    );
    const [workflowName, title, ...args] = output.trim().split("\n");
    expect(workflowName).toBe("openclaw-performance.yml");
    expect(title).toBe("OpenClaw Performance full-release-validation-77-1");
    expect(args).toContain("mode=qa-lab");
    expect(
      releaseChildDispatchInputs(
        readFileSync(".github/workflows/openclaw-performance.yml", "utf8"),
        args,
      ),
    ).toMatchObject({
      target_ref: "b".repeat(40),
      mode: "qa-lab",
      profile: "release",
      repeat: "3",
      deep_profile: "false",
      live_openai_candidate: "false",
      fail_on_regression: String(profile !== "beta"),
      publish_reports: "false",
    });
  },
);

describe("full release same-parent recovery workflow", () => {
  it("normalizes scalar dispatch defaults and rejects unfamiliar declarations", () => {
    const contents = `on:
  workflow_dispatch:
    inputs:
      enabled:
        type: boolean
      count:
        type: number
      label:
        type: string
      quoted:
        type: string
        default: "value"
      ref:
        type: choice
        default: main
        options:
          - main
      dispatch_id:
        type: string
        default: "quoted"
`;
    const expected = { enabled: "false", count: "0", label: "", quoted: "value", ref: "main" };
    expect(releaseChildDispatchInputs(contents, [])).toEqual(expected);
    expect(
      releaseChildDispatchInputs(contents, [
        "-f",
        "label=exact=bytes",
        "-f",
        "dispatch_id=ignored",
      ]),
    ).toEqual({ ...expected, label: "exact=bytes" });
    expect(() => releaseChildDispatchInputs(contents, ["-f", "unknown=true"])).toThrow("argument");
    expect(() =>
      releaseChildDispatchInputs(contents.replace("    inputs:", "    inputs: &defaults"), []),
    ).toThrow();
  });

  it.each(["failure", "success", "missing"])(
    "reports %s locale diagnostics without changing validation evidence",
    (conclusion) => {
      const summaryStep = step("watch", "Summarize locale validation");
      const root = tempDirs.make("openclaw-release-locales-");
      const diagnosticPath = join(root, "diagnostics.json");
      const summaryPath = join(root, "summary.md");
      const jobs = [
        { name: "native-i18n", conclusion: "success" },
        { name: "control-ui-i18n", conclusion },
      ];
      const diagnostic = JSON.stringify({
        state: "blocked_complete",
        children: conclusion === "missing" ? {} : { normalCi: { timing: { jobs } } },
      });
      writeFileSync(diagnosticPath, diagnostic);
      const output = execFileSync("bash", ["-e", "-c", String(summaryStep.run)], {
        env: {
          PATH: process.env.PATH,
          DIAGNOSTIC_DRAIN_PATH: diagnosticPath,
          GITHUB_STEP_SUMMARY: summaryPath,
        },
        encoding: "utf8",
      });
      const summary = readFileSync(summaryPath, "utf8");
      expect(summary).toContain(
        `| control-ui-i18n | ${conclusion === "missing" ? "not recorded" : conclusion} |`,
      );
      expect(summary).toContain(
        `| native-i18n | ${conclusion === "missing" ? "not recorded" : "success"} |`,
      );
      expect(output.includes("::warning::")).toBe(conclusion === "failure");
      if (conclusion === "failure") {
        expect(summary).toContain("> [!WARNING]");
      }
      expect(readFileSync(diagnosticPath, "utf8")).toBe(diagnostic);
    },
  );

  it("dispatches fresh child work only on attempt one while allowing artifact recovery", () => {
    expect(workflow.on.workflow_dispatch.inputs).not.toHaveProperty("continuation_plan_json");
    let workloadDispatches = 0;
    let artifactDispatches = 0;
    for (const job of Object.values(workflow.jobs)) {
      const artifact = (
        job.env?.CHILD_WORKFLOW_KIND ?? job.env?.PREFLIGHT_FIRST_CHILD_WORKFLOW_KIND
      )?.startsWith("artifact-");
      const dispatches = (job.steps ?? []).filter((entry) =>
        String(entry.name).startsWith("Dispatch"),
      );
      for (const dispatch of dispatches) {
        const env = dispatch.env as Record<string, unknown> | undefined;
        if (!artifact && env?.CHILD_WORKFLOW_KIND) {
          workloadDispatches += 1;
          expect(String(job.if)).toContain("github.run_attempt == 1");
        } else if (artifact) {
          artifactDispatches += 1;
          expect(String(job.if)).not.toContain("github.run_attempt");
          const recovery = job.steps.find(
            (entry) => entry.name === "Recover original artifact producer",
          );
          assert(recovery);
          for (const reused of job.env?.PUBLICATION_ARTIFACTS_REUSED
            ? ["false", "true"]
            : [undefined]) {
            for (const attempt of [1, 2]) {
              const context = {
                github: { run_attempt: attempt },
                env: { PUBLICATION_ARTIFACTS_REUSED: reused },
              };
              expect(runInNewContext(String(dispatch.if), context)).toBe(
                attempt === 1 && reused !== "true",
              );
              const recoveryCondition: unknown = recovery.if ?? "true";
              assert(typeof recoveryCondition === "string");
              expect(runInNewContext(recoveryCondition, context)).toBe(reused !== "true");
            }
          }
        }
      }
    }
    const original = step("npm_preflight_first", "Verify initial npm preflight on retry");
    expect(original.if).toBe("github.run_attempt != 1 && github.job == 'npm_preflight_first'");
    expect(original.run).toBe("node scripts/full-release-artifacts.mjs verify-initial-npm");
    expect(workloadDispatches).toBeGreaterThan(0);
    expect(artifactDispatches).toBeGreaterThan(0);
    expect(String(workflow.jobs.qualify_npm_package?.if)).not.toContain("github.run_attempt");
    expect(workflow.jobs.release_execution_plan?.needs).toEqual(
      expect.arrayContaining([
        "prepare_npm_package",
        "npm_preflight_first",
        "qualify_npm_package",
        "prepare_plugin_npm",
        "prepare_docker_release",
      ]),
    );
    expect(workflow.jobs.summary?.env).toMatchObject({
      NPM_PREPARATION_RESULT:
        "${{ needs.resolve_target.outputs.preflight_first == 'true' && needs.npm_preflight_first.result || needs.prepare_npm_package.result }}",
      NPM_QUALIFICATION_RESULT: "${{ needs.qualify_npm_package.result }}",
      PLUGIN_NPM_PREPARATION_RESULT: "${{ needs.prepare_plugin_npm.result }}",
      DOCKER_PREPARATION_RESULT: "${{ needs.prepare_docker_release.result }}",
    });
    expect(source).not.toContain("continuationSource");
    expect(source).not.toContain("continuation_plan_json");
  });

  it.each([
    ["unresolved", "failure", true, false],
    ["missing admission", "success", false, false],
    ["distinct SHA", "success", true, false],
    ["same SHA", "success", true, true],
  ] as const)("uses materialized verifier paths with %s", (_label, result, admitted, sameSha) => {
    const verifierSha = "a".repeat(40);
    const targetSha = "b".repeat(40);
    const workflowSha = sameSha ? verifierSha : "c".repeat(40);
    const verifierCheckedOut = result === "success" && admitted;
    const expressionEnv: Record<string, unknown> = {};
    const evaluate = (expression: unknown): unknown => {
      assert(typeof expression === "string");
      return runInNewContext(expression.replace(/^\$\{\{|\}\}$/gu, ""), {
        needs: {
          resolve_target: {
            result,
            outputs: {
              source_admission_json: JSON.stringify({
                qualificationAdmission: admitted ? { workflowSha: verifierSha } : null,
              }),
              sha: targetSha,
            },
          },
        },
        env: expressionEnv,
        github: { workspace: "/workspace", sha: workflowSha },
        inputs: { qualification_workflow_sha: verifierCheckedOut ? verifierSha : "" },
        fromJSON: JSON.parse,
        format: (pattern: string, ...values: string[]) =>
          pattern.replace(/\{(\d+)\}/gu, (_, index: string) => {
            const value = values[Number(index)];
            assert(value !== undefined);
            return value;
          }),
      });
    };
    for (const caller of ["release_decision", "diagnostic_drain"]) {
      expect(evaluate(workflowJob(caller).with?.qualification_workflow_sha)).toBe(
        verifierCheckedOut ? verifierSha : "",
      );
    }
    expect(evaluate(step("watch", "Checkout release state tooling").if ?? "true")).toBe(true);
    expect(workflowJob("watch").env?.OPENCLAW_RELEASE_WAIVERS_PATH).toBe(
      "${{ github.workspace }}/scripts/lib/release-validation-waivers.json",
    );
    for (const jobName of ["watch", "summary", "release_execution_plan", "evidence_reuse"]) {
      const job = jobName === "watch" ? watcher.jobs.watch : workflow.jobs[jobName];
      assert(job);
      if (jobName !== "watch") {
        expect(step(jobName, "Install qualification verifier dependencies").run, jobName).toBe(
          "pnpm install --filter openclaw... --fail-if-no-match --frozen-lockfile --prefer-offline --ignore-scripts",
        );
      }
      const summary = jobName === "summary";
      const expectedCheckout = verifierCheckedOut && !(summary && sameSha);
      const verifierRoot = expectedCheckout ? "/workspace/qualification-verifier" : "/workspace";
      const checkout = step(jobName, "Checkout admitted qualification verifier");
      if (summary && job.env?.QUALIFICATION_VERIFIER_SUBDIR) {
        expressionEnv.QUALIFICATION_VERIFIER_SUBDIR = evaluate(
          job.env.QUALIFICATION_VERIFIER_SUBDIR,
        );
      }
      expect(evaluate(checkout.if), jobName).toBe(expectedCheckout);
      if (expectedCheckout || jobName === "watch") {
        expect(evaluate((checkout.with as Record<string, unknown>).ref), jobName).toBe(
          expectedCheckout ? verifierSha : "",
        );
      }
      if (summary) {
        const subdir = expectedCheckout ? "qualification-verifier" : ".";
        const controller = step(jobName, "Checkout release state verifier").with as Record<
          string,
          unknown
        >;
        expect(evaluate(controller.ref)).toBe(workflowSha);
        expressionEnv.RELEASE_STATE_TOOLING = job.env?.RELEASE_STATE_TOOLING;
        expect(evaluate(controller["sparse-checkout"])).toBe(
          expectedCheckout ? "scripts\n.github/actions/setup-pnpm-store-cache" : "",
        );
        const setup = step(jobName, "Setup qualification verifier dependencies").with as Record<
          string,
          unknown
        >;
        expect(
          evaluate(
            step(jobName, "Install qualification verifier dependencies")["working-directory"],
          ),
        ).toBe(subdir);
        for (const [input, file] of [
          ["package-manager-file", "package.json"],
          ["lockfile-path", "pnpm-lock.yaml"],
        ] as const) {
          const [expression, suffix] = String(setup[input]).split("}}/");
          expect(evaluate(`${expression}}}`)).toBe(subdir);
          expect(suffix).toBe(file);
        }
      }
      if (job.env?.RELEASE_STATE_SCRIPT) {
        expect(evaluate(job.env.RELEASE_STATE_SCRIPT), jobName).toBe(
          `${verifierRoot}/scripts/full-release-validation-state.mjs`,
        );
      }
      if (jobName === "release_execution_plan") {
        const seal = step(jobName, "Seal immutable release execution plan");
        const env = seal.env as Record<string, unknown>;
        expect(evaluate(env.RELEASE_STATE_SCRIPT)).toBe(
          `${verifierRoot}/scripts/full-release-validation-state.mjs`,
        );
        expect(seal.run).toContain('node "$RELEASE_STATE_SCRIPT" plan');
      }
      for (const entry of job.steps) {
        const env = entry.env as Record<string, unknown> | undefined;
        if (env?.OPENCLAW_RELEASE_CI_SUMMARY_VALIDATOR) {
          expect(
            env.OPENCLAW_RELEASE_WAIVERS_PATH ?? job.env?.OPENCLAW_RELEASE_WAIVERS_PATH,
            jobName,
          ).toBe(
            jobName === "evidence_reuse"
              ? "${{ github.workspace }}/workflow/scripts/lib/release-validation-waivers.json"
              : "${{ github.workspace }}/scripts/lib/release-validation-waivers.json",
          );
          const root =
            jobName === "evidence_reuse" && !verifierCheckedOut
              ? "/workspace/workflow"
              : verifierRoot;
          expect(
            String(evaluate(env.OPENCLAW_RELEASE_CI_SUMMARY_VALIDATOR)).replace("/./", "/"),
            jobName,
          ).toBe(`${root}/scripts/release-ci-summary.mjs`);
        }
      }
    }
    for (const [jobName, stepName] of [
      ["evidence_reuse", "Find reusable validation evidence"],
      ["summary", "Write release validation manifest"],
    ] as const) {
      const env = step(jobName, stepName).env as Record<string, unknown>;
      expect(evaluate(env.TARGET_SHA)).toBe(targetSha);
    }
  });

  it("restores the immutable attempt-one plan instead of rebuilding child identity", () => {
    const cache = step("release_execution_plan", "Cache immutable release execution plan");
    const restore = step(
      "release_execution_plan",
      "Restore immutable release execution plan artifact",
    );
    const inputsRestore = step(
      "release_execution_plan",
      "Restore immutable release execution plan inputs",
    );
    const inputsUpload = step(
      "release_execution_plan",
      "Upload immutable release execution plan inputs",
    );
    const upload = step("release_execution_plan", "Upload immutable release execution plan");
    expect(cache).toMatchObject({
      id: "plan_cache",
      "continue-on-error": true,
      with: {
        key: "full-release-execution-plan-v2-${{ github.run_id }}",
        path: "full-release-execution-plan",
      },
    });
    expect(cache.with).not.toHaveProperty("fail-on-cache-miss");
    expect(restore).toMatchObject({
      id: "plan_restore",
      "continue-on-error": true,
      if: "${{ always() && github.run_attempt != 1 && steps.plan_cache.outputs.cache-hit != 'true' }}",
      with: {
        "github-token": "${{ github.token }}",
        name: "full-release-execution-plan-${{ github.run_id }}",
        path: "${{ github.workspace }}/full-release-execution-plan",
        "run-id": "${{ github.run_id }}",
      },
    });
    expect(inputsRestore).toMatchObject({
      id: "plan_inputs_restore",
      if: "${{ always() && github.run_attempt != 1 && steps.plan_cache.outputs.cache-hit != 'true' && steps.plan_restore.outcome != 'success' }}",
      with: {
        name: "full-release-execution-plan-inputs-${{ github.run_id }}-1",
        path: "${{ github.workspace }}/full-release-execution-plan-inputs",
        "run-id": "${{ github.run_id }}",
      },
    });
    expect(inputsUpload).toMatchObject({
      id: "plan_inputs_upload",
      if: "${{ github.run_attempt == 1 && steps.plan_inputs.outcome == 'success' }}",
      with: {
        name: "full-release-execution-plan-inputs-${{ github.run_id }}-1",
        overwrite: false,
      },
    });
    expect(upload).toMatchObject({
      if: "${{ always() && steps.plan.outputs.sha256 != '' && steps.plan.outputs.source_parent_attempt == '1' && (steps.plan_inputs_upload.outcome == 'success' || steps.plan_inputs_restore.outcome == 'success') }}",
      with: {
        name: "full-release-execution-plan-${{ github.run_id }}",
        overwrite: false,
      },
    });
    const earlyRestore = step("resolve_target", "Restore immutable plan for publication admission");
    expect(earlyRestore.with).toEqual(cache.with);
    expect(earlyRestore.uses).toContain("actions/cache/restore@");
    expect(earlyRestore.if).toBe("github.run_attempt != 1");
    const restoredUpload = step(
      "resolve_target",
      "Upload restored immutable release execution plan",
    );
    expect(restoredUpload.if).toBe(
      "${{ github.run_attempt != 1 && steps.publication_plan_cache.outputs.cache-hit == 'true' }}",
    );
    expect(restoredUpload.with).toEqual(upload.with);
    expect(step("resolve_target", "Upload immutable publication admission").if).toBeUndefined();
    const resolver = workflow.jobs.resolve_target;
    if (!resolver) {
      throw new Error("missing resolve_target job");
    }
    const steps = resolver.steps;
    expect(
      steps.indexOf(step("resolve_target", "Restore immutable plan for publication admission")),
    ).toBeLessThan(steps.indexOf(step("resolve_target", "Admit publication source")));
  });

  it("keeps immutable plan artifacts parent-bound and non-overwriting", () => {
    const artifactSteps = allSteps.filter((entry) =>
      /^(?:Upload|Download|Restore).*immutable release execution plan/u.test(String(entry.name)),
    );
    expect(artifactSteps.length).toBeGreaterThan(0);
    for (const entry of artifactSteps) {
      const options = entry.with as Record<string, unknown>;
      expect(options.name).toContain("${{ github.run_id }}");
      if (String(entry.name).startsWith("Upload")) {
        expect(options.overwrite).toBe(false);
      } else if (String(entry.name).startsWith("Restore")) {
        expect(options["run-id"]).toBe("${{ github.run_id }}");
      }
    }
  });

  it("waits for installation quota before candidate dispatch", () => {
    const candidateSteps = workflow.jobs.candidate_acquisition?.steps ?? [];
    const quotaIndex = candidateSteps.findIndex(
      (candidate) => candidate?.name === "Wait for candidate acquisition GitHub API quota",
    );
    const dispatchIndex = candidateSteps.findIndex(
      (candidate) => candidate?.name === "Dispatch immutable validation candidate producer",
    );
    expect(quotaIndex).toBeGreaterThan(-1);
    expect(dispatchIndex).toBeGreaterThan(quotaIndex);
    expect(String(candidateSteps[quotaIndex]?.if)).toContain("github.run_attempt == 1");
  });

  it("only fail-fast decision collection can cancel children", () => {
    expect(step("watch", "Evaluate release state").env).toMatchObject({
      FAIL_FAST: "${{ inputs.mode == 'decision' && inputs.fail_fast || false }}",
      FULL_RELEASE_STATE_MODE: "${{ inputs.mode }}",
    });
    expect(workflowJob("release_decision").with?.mode).toBe("decision");
    expect(workflowJob("diagnostic_drain").with?.mode).toBe("drain");
  });
});
