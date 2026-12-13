import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { runCiGitStep } from "./ci-git-owner.test-support.js";
import { evaluateWorkflowExpression, readCiWorkflow } from "./ci-workflow.test-support.js";
import { files } from "./docs-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const workflow = parse(fs.readFileSync(".github/workflows/docs-agent.yml", "utf8"));
// Codex runs in the read-only review job; only its patch reaches the write job.
const reviewJob = workflow.jobs["update-docs"];
const writerJob = workflow.jobs["commit-docs"];
type WorkflowStep = { name?: string; run?: string; uses?: string };
function workflowScript(job: { steps: WorkflowStep[] }, name: string): string {
  const script = job.steps.find((step) => step.name === name)?.run;
  if (!script) {
    throw new Error(`Missing Docs Agent step: ${name}`);
  }
  return script;
}
function runShell(root: string, script: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync("bash", ["--noprofile", "--norc", "-c", script], {
    cwd: root,
    encoding: "utf8",
    timeout: 10_000,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      RUNNER_TEMP: root,
      CI_GIT_OWNER: resolve(".github/actions/git-owner/owner.py"),
      ...env,
    },
  });
}
const runNode = (script: string, options: Record<string, string>, ...args: string[]) =>
  execFileSync(process.execPath, [
    resolve(`scripts/${script}.mjs`),
    ...args,
    ...Object.entries(options).flatMap(([key, value]) => [`--${key}`, value]),
  ]);
const mainSha = "a".repeat(40);
const parentSha = "b".repeat(40);
const previousSha = "c".repeat(40);
const currentRun = {
  id: 123,
  run_attempt: 1,
  created_at: "2026-08-28T23:00:00Z",
  status: "in_progress",
  conclusion: null,
  head_sha: mainSha,
};
type WorkflowRun = Omit<typeof currentRun, "conclusion"> & {
  conclusion: string | null;
  review?: "denied" | "gated";
  write?: "failure" | "pending" | "legacy" | "not listed";
};

async function runGate(runs: WorkflowRun[], signal: AbortSignal) {
  const report = await runCiGitStep({
    signal,
    workflow: {
      file: ".github/workflows/docs-agent.yml",
      job: "update-docs",
      step: "Gate trusted main activity and hourly cadence",
    },
    fetchResults: [],
    revisions: { "origin/main": mainSha, [`${mainSha}^`]: parentSha },
    commandResults: Object.fromEntries(
      [previousSha, parentSha].map((sha) => [`cat-file -e ${sha}^{commit}`, { code: 0 }]),
    ),
    env: {
      EVENT_NAME: "workflow_run",
      WORKFLOW_HEAD_SHA: mainSha,
      GITHUB_RUN_ID: String(currentRun.id),
    },
    workflowRuns: runs,
    workflowJobs: runs.map((run) => ({
      runId: run.id,
      runAttempt: run.run_attempt,
      jobs: [
        {
          name: "update-docs",
          status: run.write === "not listed" ? "completed" : run.status,
          conclusion:
            run.review === "denied"
              ? "skipped"
              : run.write === "not listed"
                ? "success"
                : run.conclusion,
          steps: [
            {
              name: "Run Codex docs agent",
              status: run.write === "not listed" ? "completed" : run.status,
              conclusion: run.review
                ? "skipped"
                : run.write === "not listed"
                  ? "success"
                  : run.conclusion,
            },
          ],
        },
        // The write job exists once the review job settles, and runs only for a patch.
        ...(run.status === "completed" && run.write !== "legacy" && run.write !== "not listed"
          ? [
              {
                name: "commit-docs",
                status: run.write === "pending" ? "in_progress" : "completed",
                conclusion:
                  run.review || run.conclusion !== "success"
                    ? "skipped"
                    : run.write === "pending"
                      ? null
                      : (run.write ?? "success"),
                steps: [],
              },
            ]
          : []),
      ],
    })),
  });
  expect(report.code, report.output).toBe(0);
  return { stdout: report.output, output: report.githubOutput };
}
function admittedOutput(reviewBase: string) {
  return [
    "run_agent=true",
    `base_sha=${mainSha}`,
    `review_base_sha=${reviewBase}`,
    `review_head_sha=${mainSha}`,
    "",
  ].join("\n");
}

describe.skipIf(process.platform === "win32")("Docs Agent gate", () => {
  const git = (root: string, ...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  const mirror = "CHANGELOG/2026.9.4.md";
  const page = "docs/releases/2026.9.4.md";
  const record = "CHANGELOG/records/2026.9.4.md";
  const source = "src/example.js";
  const planted = "node_modules/.bin/pnpm";
  // Main as both jobs check it out, with pnpm's git-ignored install directory.
  function checkoutMain() {
    const root = tempDirs.make("docs-agent-main-");
    const { write } = files(root);
    write(".gitignore", "node_modules/\n");
    write(source, "export const value = 1;\n");
    fs.symlinkSync(resolve("scripts"), join(root, "scripts"), "dir");
    write("CHANGELOG/2026.8.1.md", "## 2026.8.1\n\nHistorical notes.\n");
    write(record, "## 2026.9.4\n\nFrozen contribution record.\n");
    write(page, "# Release notes\n\nApproved source prose.\n");
    write("README.md", "# Fixture\n");
    const regenerate = () =>
      runNode("render-release-changelog", {
        root,
        version: "2026.9.4",
        source: page,
        output: join(root, mirror),
      });
    regenerate();
    git(root, "init", "-q");
    git(root, "add", ".");
    git(root, "config", "user.name", "Fixture");
    git(root, "config", "user.email", "fixture@example.invalid");
    git(root, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
    return { root, write, regenerate };
  }
  function capturePatch(root: string) {
    const temp = tempDirs.make("docs-agent-review-temp-");
    const output = join(temp, "github-output");
    fs.writeFileSync(output, "");
    const result = runShell(root, workflowScript(reviewJob, "Capture docs patch"), {
      RUNNER_TEMP: temp,
      GITHUB_OUTPUT: output,
    });
    return {
      status: result.status,
      log: result.stdout + result.stderr,
      hasPatch: fs.readFileSync(output, "utf8") === "has_patch=true\n",
      patch: join(temp, "docs-agent.patch"),
    };
  }
  // The write job sees a fresh checkout of main and the downloaded patch, nothing else.
  function enforcePatch(main: string, patch: string) {
    const root = tempDirs.make("docs-agent-write-");
    git(main, "clone", "-q", main, root);
    const temp = tempDirs.make("docs-agent-write-temp-");
    fs.mkdirSync(join(temp, "docs-agent-patch"));
    fs.copyFileSync(patch, join(temp, "docs-agent-patch/docs-agent.patch"));
    const result = runShell(root, workflowScript(writerJob, "Enforce existing-docs-only patch"), {
      RUNNER_TEMP: temp,
    });
    return { root, status: result.status, log: result.stdout + result.stderr };
  }
  const writtenOutsideDocs = (root: string) =>
    git(root, "diff", "HEAD", "--name-only")
      .split("\n")
      .filter((path) => path && !/^(?:docs\/|CHANGELOG\/|README\.md$)/u.test(path));

  it.each(["mirror", "ignored file", "initial", "record", "independent edit", "source"])(
    "lets only an exact regeneration of an existing docs mirror reach the write job (%s)",
    (change) => {
      const { root, write, regenerate } = checkoutMain();
      if (change === "initial") {
        fs.appendFileSync(join(root, "CHANGELOG/2026.8.1.md"), "Changed history.\n");
      } else if (change === "record") {
        fs.appendFileSync(join(root, record), "Changed accounting.\n");
      } else if (change === "independent edit") {
        fs.appendFileSync(join(root, mirror), "Unapproved independent prose.\n");
      } else {
        fs.appendFileSync(join(root, page), "\nCorrected source detail.\n");
        regenerate();
      }
      if (change === "source") {
        write(source, "export const value = 2;\n");
      } else if (change === "ignored file") {
        write(planted, "#!/bin/sh\nexit 0\n");
      }
      const captured = capturePatch(root);
      expect(captured, captured.log).toMatchObject({ status: 0, hasPatch: true });
      expect(fs.readFileSync(captured.patch, "utf8")).not.toContain("node_modules");

      const written = enforcePatch(root, captured.patch);
      const admitted = change === "mirror" || change === "ignored file";
      expect(written.status, written.log).toBe(admitted ? 0 : 1);
      if (!admitted) {
        expect(written.log).toMatch(
          /Docs agent may only (edit existing regular documentation files|regenerate an existing docs mirror)/u,
        );
      }
      expect(writtenOutsideDocs(written.root)).toEqual([]);
      expect(fs.existsSync(join(written.root, "node_modules"))).toBe(false);
      if (admitted) {
        for (const path of [mirror, page]) {
          expect(fs.readFileSync(join(written.root, path))).toEqual(
            fs.readFileSync(join(root, path)),
          );
        }
      }
    },
  );

  it.each(["untracked page", "index-only source"])(
    "hands the write job no patch for %s",
    (change) => {
      const { root, write } = checkoutMain();
      if (change === "untracked page") {
        write("docs/new.md", "# New page\n");
      } else {
        write(source, "export const value = 2;\n");
        git(root, "add", ".");
        write(source, "export const value = 1;\n");
      }
      const captured = capturePatch(root);
      expect(captured, captured.log).toMatchObject({
        status: change === "untracked page" ? 1 : 0,
        hasPatch: false,
      });
    },
  );

  it.each(["ignored executable", "new page", "symlink", "mode", "source"])(
    "rejects a forged patch before it writes the checkout (%s)",
    (change) => {
      const { root, write } = checkoutMain();
      if (change === "ignored executable") {
        write(planted, "#!/bin/sh\nexit 0\n");
        fs.chmodSync(join(root, planted), 0o755);
      } else if (change === "new page") {
        write("docs/new.md", "# New page\n");
      } else if (change === "symlink") {
        fs.rmSync(join(root, page));
        fs.symlinkSync("/etc/passwd", join(root, page));
      } else if (change === "mode") {
        fs.chmodSync(join(root, page), 0o755);
      } else {
        write(source, "export const value = 2;\n");
      }
      if (change !== "symlink" && change !== "mode") {
        fs.appendFileSync(join(root, page), "\nPlausible docs edit.\n");
      }
      // A compromised review job is not bound to its capture step.
      git(root, "add", "--all", "--force");
      const patch = join(tempDirs.make("docs-agent-forged-"), "docs-agent.patch");
      fs.writeFileSync(patch, git(root, "diff", "--cached", "HEAD", "--binary"));
      git(root, "reset", "-q");

      const written = enforcePatch(root, patch);
      expect(written.status, written.log).toBe(1);
      expect(written.log).toContain(
        "Docs agent may only edit existing regular documentation files:",
      );
      expect(writtenOutsideDocs(written.root)).toEqual([]);
      expect(fs.existsSync(join(written.root, "node_modules"))).toBe(false);
      expect(fs.existsSync(join(written.root, "docs/new.md"))).toBe(false);
      expect(fs.lstatSync(join(written.root, page)).mode & 0o170111).toBe(0o100000);
    },
  );

  it("does not let the current REST run throttle itself", async ({ signal }) => {
    const result = await runGate([currentRun], signal);
    expect(result.output).toBe(admittedOutput(parentSha));
  });

  it.for([
    ["queued", "queued", null],
    ["in progress", "in_progress", null],
    ["completed", "completed", "success"],
    ["failed", "completed", "failure"],
  ] as const)("throttles another %s run", async ([_label, status, conclusion], { signal }) => {
    const other = { ...currentRun, id: 122, status, conclusion, head_sha: previousSha };
    const result = await runGate([currentRun, other], signal);
    expect(result.output).toBe("run_agent=false\n");
  });

  const completedRun = (changes: Partial<WorkflowRun>): WorkflowRun => ({
    ...currentRun,
    id: 122,
    status: "completed",
    conclusion: "success",
    head_sha: parentSha,
    ...changes,
  });
  const reviewedRun = completedRun({
    id: 121,
    created_at: "2026-08-28T21:00:00Z",
    head_sha: previousSha,
  });
  const history = (changes: Partial<WorkflowRun>, reviewed = reviewedRun): WorkflowRun[] => [
    currentRun,
    completedRun(changes),
    reviewed,
  ];
  it("preserves the review base from a successful legacy single-job run", async ({ signal }) => {
    const runs = history({ created_at: "2026-08-28T21:30:00Z", write: "legacy" });
    expect((await runGate(runs, signal)).output).toBe(admittedOutput(parentSha));
  });

  const reviews: NonNullable<WorkflowRun["review"]>[] = ["denied", "gated"];
  const writes: NonNullable<WorkflowRun["write"]>[] = ["failure", "pending"];
  it.for([
    {
      name: "the current id with an older REST snapshot",
      runs: [
        { ...currentRun, created_at: "2026-08-28T21:00:00Z", head_sha: parentSha },
        completedRun({ created_at: "2026-08-28T20:00:00Z", head_sha: previousSha }),
      ],
    },
    ...[
      ["skipped", currentRun.created_at],
      ["cancelled", currentRun.created_at],
      ["cancelled", "2026-08-28T22:29:59Z"],
    ].map(([conclusion, created_at]) => ({
      name: `${conclusion} history from ${created_at}`,
      runs: history(
        { conclusion, created_at },
        { ...reviewedRun, created_at: "2026-08-28T22:29:58Z" },
      ),
    })),
    ...reviews.flatMap((review) =>
      [currentRun.created_at, "2026-08-28T22:29:59Z"].map((created_at) => ({
        name: `${review} hourly attempt from ${created_at}`,
        runs: history({ run_attempt: 2, created_at, review }),
      })),
    ),
    ...writes.map((write) => ({
      name: `a reviewed patch whose write job is ${write}`,
      runs: history({ created_at: "2026-08-28T22:29:59Z", write }),
    })),
    {
      name: "a completed review whose write job is not listed yet",
      runs: history({
        created_at: "2026-08-28T22:29:59Z",
        status: "in_progress",
        conclusion: null,
        write: "not listed",
      }),
    },
    {
      name: "an unsuccessful agent attempt",
      runs: history({ created_at: "2026-08-28T22:29:59Z", conclusion: "failure" }),
    },
  ])(
    "does not let $name throttle admission or advance the review base",
    async ({ runs }, { signal }) => {
      expect((await runGate(runs, signal)).output).toBe(admittedOutput(previousSha));
    },
  );
});

describe("Docs Agent full-CI admission", () => {
  const verify = workflow.jobs["verify-ci"];
  const repo = { owner: "openclaw", repo: "openclaw" };
  const confirmedStep = "Confirm validated workflow revision";
  const source = {
    id: 456,
    run_attempt: 2,
    event: "schedule",
    display_title: "CI",
    path: ".github/workflows/ci.yml",
    head_branch: "main",
    head_sha: mainSha,
    status: "completed",
    conclusion: "success",
    actor: { login: "github-actions[bot]" },
    repository: { full_name: "openclaw/openclaw" },
    head_repository: { full_name: "openclaw/openclaw" },
  };
  const confirmedGate = {
    name: "openclaw/ci-gate",
    head_sha: mainSha,
    conclusion: "success",
    steps: [{ name: confirmedStep, conclusion: "success" }],
  };
  const evaluate = (value: string, context: Parameters<typeof evaluateWorkflowExpression>[1]) =>
    evaluateWorkflowExpression(value.startsWith("${{") ? value : "${{ " + value + " }}", context);

  type AdmissionOptions = {
    event?: Partial<typeof source>;
    observedRun?: Partial<typeof source>;
    latestRun?: Partial<typeof source>;
    currentMain?: string;
    jobs?: (typeof confirmedGate)[];
    ciOnPush?: string;
    manual?: boolean;
    actor?: string;
    apiFails?: boolean;
  };
  async function admit(options: AdmissionOptions = {}) {
    const event = { ...source, ...options.event };
    const run = { ...event, ...options.observedRun };
    const outputs: Record<string, string> = { allowed: "false" };
    const context = {
      repository: "openclaw/openclaw",
      runAttempt: 1,
      eventName: options.manual ? ("workflow_dispatch" as const) : ("workflow_run" as const),
      actor: options.actor ?? "github-actions[bot]",
      githubEvent: { workflow_run: event },
      ciOnPush: options.ciOnPush ?? "",
    };
    const getWorkflowRun = vi
      .fn<() => Promise<{ data: typeof run }>>()
      .mockResolvedValueOnce({ data: run })
      .mockResolvedValue({ data: { ...run, ...options.latestRun } });
    if (options.apiFails) {
      getWorkflowRun.mockReset().mockRejectedValue(new Error("GitHub unavailable"));
    }
    const getBranch = async () => ({ data: { commit: { sha: options.currentMain ?? mainSha } } });
    const listJobsForWorkflowRunAttempt = vi.fn();
    const paginate = vi.fn(async () => options.jobs ?? [confirmedGate]);
    const actions = { getWorkflowRun, listJobsForWorkflowRunAttempt };
    const rest = { actions, repos: { getBranch } };
    if (evaluate(verify.if, context)) {
      await runInNewContext("(async () => {" + verify.steps[0].with.script + "})()", {
        context: { eventName: context.eventName, repo, payload: { workflow_run: event } },
        github: { rest, paginate },
        core: {
          setOutput: (key: string, value: string) => {
            outputs[key] = value;
          },
          info() {},
        },
      });
    }
    const allowed = evaluate(reviewJob.if, {
      ...context,
      additionalNeeds: { "verify-ci": { outputs } },
    });
    return { allowed, outputs, getWorkflowRun, paginate, listJobsForWorkflowRunAttempt };
  }

  const fullPush: AdmissionOptions = {
    ciOnPush: "true",
    event: { event: "push", actor: { login: "maintainer" } },
  };
  const admissionCases: [string, AdmissionOptions, boolean][] = [
    ["a successful exact-attempt scheduled run", {}, true],
    ["an opted-in full main push", fullPush, true],
    ["explicit non-bot Docs Agent manual admission", { manual: true, actor: "maintainer" }, true],
    ["bot Docs Agent manual admission", { manual: true }, false],
  ];
  it.each(admissionCases)("applies admission policy to %s", async (_name, options, allowed) => {
    const result = await admit(options);
    expect(result.allowed).toBe(allowed);
    expect(result.outputs.base_sha).toBe(allowed ? mainSha : undefined);
    if (options.manual) {
      expect(result.getWorkflowRun).not.toHaveBeenCalled();
    } else {
      expect(result.paginate).toHaveBeenCalledExactlyOnceWith(
        result.listJobsForWorkflowRunAttempt,
        {
          owner: "openclaw",
          repo: "openclaw",
          run_id: 456,
          attempt_number: 2,
          per_page: 100,
        },
      );
    }
  });

  it("rejects a foreign source repository before resolving privileged CI evidence", async () => {
    const result = await admit({
      event: { head_repository: { full_name: "fork/openclaw" } },
    });
    expect(result.allowed).toBe(false);
    expect(result.outputs).toEqual({ allowed: "false" });
    expect(result.getWorkflowRun).not.toHaveBeenCalled();
    expect(result.paginate).not.toHaveBeenCalled();
  });

  it.each([
    { event: "workflow_dispatch", display_title: "CI hourly-main-123-1" },
    { event: "workflow_dispatch", display_title: "CI release validation" },
    { event: "pull_request" },
  ])("rejects unrelated CI completion without reading evidence: %j", async (event) => {
    const result = await admit({ event });
    expect(result.allowed).toBe(false);
    expect(result.getWorkflowRun).not.toHaveBeenCalled();
  });

  it("does not allocate verification or write concurrency for default security-only push completions", async () => {
    const result = await admit({
      event: { event: "push", actor: { login: "maintainer" }, display_title: "CI" },
    });
    expect(result.allowed).toBe(false);
    expect(result.getWorkflowRun).not.toHaveBeenCalled();
    expect({ concurrency: workflow.concurrency, permissions: workflow.permissions }).toEqual({
      concurrency: undefined,
      permissions: { actions: "read", contents: "read" },
    });
    expect({ needs: reviewJob.needs, concurrency: reviewJob.concurrency }).toEqual({
      needs: "verify-ci",
      concurrency: { group: "docs-agent-main", "cancel-in-progress": false },
    });
  });

  it("issues the write token only on a runner that never hosted Codex", () => {
    const codex = (job: { steps: WorkflowStep[] }) =>
      (job.steps ?? []).filter((step) => step.uses?.startsWith("openai/codex-action@"));
    // This assertion also fails on the original single-job workflow.
    const modelJobs = Object.values(workflow.jobs).filter(
      (job) => codex(job as { steps: WorkflowStep[] }).length > 0,
    ) as { permissions: { contents: string } }[];
    expect(modelJobs.map((job) => job.permissions.contents)).toEqual(["read"]);
    expect(codex(reviewJob)).toHaveLength(1);
    expect(reviewJob.permissions).toEqual({ actions: "read", contents: "read" });
    expect(codex(writerJob)).toEqual([]);
    expect({ needs: writerJob.needs, permissions: writerJob.permissions }).toEqual({
      needs: ["verify-ci", "update-docs"],
      permissions: { contents: "write" },
    });
    expect(
      writerJob.steps.find((step: WorkflowStep) => step.name === "Checkout reviewed main").with.ref,
    ).toBe("${{ needs.verify-ci.outputs.base_sha }}");
    expect(
      writerJob.steps.find((step: WorkflowStep) => step.name === "Setup Node environment").with[
        "cache-mode"
      ],
    ).toBe("off");
    const context = {
      repository: "openclaw/openclaw",
      runAttempt: 1,
      eventName: "workflow_dispatch" as const,
    };
    for (const [hasPatch, admitted] of [
      ["true", true],
      ["", false],
    ] as const) {
      expect(
        evaluate(writerJob.if, {
          ...context,
          additionalNeeds: {
            "verify-ci": { outputs: { allowed: "true", base_sha: mainSha } },
            "update-docs": { outputs: { has_patch: hasPatch, base_sha: previousSha } },
          },
        }),
      ).toBe(admitted);
    }
  });

  const rejectedEvidence: AdmissionOptions[] = [
    ...["skipped", "failure"].map((conclusion) => ({
      ciOnPush: fullPush.ciOnPush,
      event: fullPush.event,
      jobs: [{ ...confirmedGate, conclusion }],
    })),
    ...[
      { id: 999 },
      { head_sha: previousSha },
      { run_attempt: 3 },
      { path: ".github/workflows/other.yml" },
      { head_branch: "topic" },
      { repository: { full_name: "fork/openclaw" } },
      { head_repository: { full_name: "fork/openclaw" } },
      { status: "in_progress" },
      { conclusion: "failure" },
      { conclusion: "cancelled" },
    ].map((observedRun) => ({ observedRun })),
    ...[
      [],
      [confirmedGate, confirmedGate],
      [{ ...confirmedGate, head_sha: previousSha }],
      [{ ...confirmedGate, steps: [] }],
      [
        {
          ...confirmedGate,
          steps: [{ name: confirmedStep, conclusion: "skipped" }],
        },
      ],
    ].map((jobs) => ({ jobs })),
    { latestRun: { run_attempt: 3, status: "in_progress" } },
    { currentMain: previousSha },
  ];
  it.each(rejectedEvidence)(
    "rejects incomplete, stale, or foreign full-CI evidence %j",
    async (options) => {
      expect((await admit(options)).allowed).toBe(false);
    },
  );

  it("propagates unavailable API evidence", async () => {
    await expect(admit({ apiFails: true })).rejects.toThrow("GitHub unavailable");
  });

  it("confirms only a successful CI aggregate for the validated workflow revision", () => {
    const producer = readCiWorkflow().jobs["ci-gate"].steps.find(
      (step: { name?: string }) => step.name === confirmedStep,
    );
    const context = {
      repository: "openclaw/openclaw",
      eventName: "workflow_dispatch" as const,
      runAttempt: 1,
      sha: mainSha,
      preflightOutputs: { checkout_revision: mainSha, validation_tier: "full" },
      includeAndroid: true,
    };
    expect(evaluate(producer.if, context)).toBe(true);
    for (const change of [
      { failed: true },
      { targetRef: previousSha },
      { releaseGate: true },
      { releaseScope: "npm-beta" },
      { includeAndroid: false },
      { preflightOutputs: { checkout_revision: previousSha, validation_tier: "full" } },
      { preflightOutputs: { checkout_revision: mainSha, validation_tier: "main" } },
    ]) {
      expect(evaluate(producer.if, { ...context, ...change })).toBe(false);
    }
    expect(evaluate(producer.if, { ...context, eventName: "push" })).toBe(true);
    expect(evaluate(producer.if, { ...context, eventName: "pull_request" })).toBe(true);
    expect(
      evaluate(producer.if, {
        ...context,
        eventName: "schedule",
        preflightOutputs: { checkout_revision: mainSha, validation_tier: "main" },
      }),
    ).toBe(false);
    for (const outcome of [{ failed: true }, { cancelled: true }]) {
      expect(evaluate(producer.if, { ...context, eventName: "schedule", ...outcome })).toBe(false);
    }
  });
});
