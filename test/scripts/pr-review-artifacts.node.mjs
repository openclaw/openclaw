import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { validateReviewArtifacts } from "../../scripts/pr-lib/review-artifacts.mjs";

const scripts = resolve("scripts");
const helper = join(scripts, "pr-lib/review-artifacts.mjs");
const head = "b".repeat(40);
const cli = (...args) => spawnSync(process.execPath, [helper, ...args], { encoding: "utf8" });

test(
  "a guarded review initialization rejects failed template output",
  { skip: process.platform === "win32" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "pr-review-artifact-write-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const local = join(root, ".local");
    mkdirSync(local);
    writeFileSync(join(local, "pr-meta.env"), "PR_NUMBER=42\n");
    writeFileSync(join(local, "pr-meta.json"), JSON.stringify({ number: 42, headRefOid: head }));
    const previous = JSON.stringify({ pr: { number: 42, headSha: "a".repeat(40) } });
    const artifact = join(local, "review.json");
    writeFileSync(artifact, previous);

    const command = [
      'source "$1"',
      "enter_worktree() { :; }",
      'require_artifact() { [ -s "$1" ]; }',
      "mark_pr_operation_side_effects_started() { :; }",
      "node() { printf '%s' '{'; return 1; }",
      "review_artifacts_init 42 || exit 1",
    ].join("\n");
    const bash = process.platform === "darwin" ? "/bin/bash" : "bash";
    const result = spawnSync(
      bash,
      ["-e", "-c", command, "pr-review-init", join(scripts, "pr-lib/review.sh")],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /review artifact templates are ready/);
    assert.equal(readFileSync(artifact, "utf8"), previous);
    assert.equal(existsSync(join(local, "superseded")), false);
  },
);

function completeSimplification(review) {
  review.simplification = {
    performed: true,
    head: review.pr.headSha,
    summary: "The synthetic change has no unnecessary machinery.",
    evidence: ["Inspected the complete fixture diff and its distinct regression boundaries."],
  };
}

function fixture(t, runtime = false) {
  const root = mkdtempSync(join(tmpdir(), "pr-review-artifacts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const review = JSON.parse(cli("template", "42", head).stdout);
  const reviewPath = join(root, "review.json");
  const metaPath = join(root, "pr-meta.json");
  writeFileSync(
    metaPath,
    JSON.stringify({
      number: 42,
      headRefOid: head,
      files: [{ path: runtime ? "src/example.ts" : "docs/example.md" }],
    }),
  );
  const validate = () => {
    writeFileSync(reviewPath, JSON.stringify(review));
    return cli("validate", reviewPath, metaPath);
  };
  return { root, review, reviewPath, metaPath, validate };
}

test(
  "reports artifact stamping and reuse on stderr only when requested",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture(t);
    const local = join(f.root, ".local");
    mkdirSync(local);
    writeFileSync(join(local, "pr-meta.env"), "PR_NUMBER=42\n");
    writeFileSync(join(local, "pr-meta.json"), readFileSync(f.metaPath));
    const hook = readFileSync(join(scripts, "pr"), "utf8").match(
      /^pr_time_phase\(\) \{[\s\S]*?^\}/mu,
    );
    assert.ok(hook);
    const run = (timings) =>
      spawnSync(
        "/bin/bash",
        [
          "-c",
          `set -euo pipefail
source "$1/pr-lib/review.sh"
${hook[0]}
enter_worktree() { :; }
require_artifact() { [ -s "$1" ]; }
mark_pr_operation_side_effects_started() { :; }
review_artifacts_init 42`,
          "fixture",
          scripts,
        ],
        {
          cwd: f.root,
          encoding: "utf8",
          env: { ...process.env, OPENCLAW_PR_PHASE_TIMINGS: timings },
        },
      );
    const timing = (phase) => new RegExp(`openclaw-pr-timing phase=${phase} seconds=[0-9.]+`, "u");
    const initial = run("");
    assert.equal(initial.status, 0, initial.stderr);
    assert.doesNotMatch(initial.stderr, /openclaw-pr-timing/u);
    const artifact = join(local, "review.json");
    const bytes = readFileSync(artifact, "utf8");
    rmSync(artifact);
    const measured = run("1");
    assert.equal(measured.status, 0, measured.stderr);
    assert.equal(measured.stdout, initial.stdout);
    assert.match(measured.stderr, timing("review-artifact-template"));
    assert.equal(readFileSync(artifact, "utf8"), bytes);
    const reused = run("1");
    assert.equal(reused.status, 0, reused.stderr);
    assert.match(reused.stdout, /already stamped/u);
    assert.match(reused.stderr, timing("review-artifact-stamp-check"));
    assert.doesNotMatch(reused.stderr, timing("review-artifact-template"));
    assert.doesNotMatch(reused.stdout, /openclaw-pr-timing/u);
    assert.equal(readFileSync(artifact, "utf8"), bytes);
  },
);

for (const runtime of [false, true]) {
  test(`unfinished ${runtime ? "runtime" : "docs"} template is honest and cannot prepare`, (t) => {
    const f = fixture(t, runtime);
    assert.equal(f.validate().status, 0);
    assert.equal(f.review.tests.result, "not_run");
    assert.equal(f.review.issueValidation.performed, false);
    assert.equal(f.review.behavioralSweep.performed, false);
    assert.equal(f.review.nitSweep, undefined);
    f.review.recommendation = "READY FOR /prepare-pr";
    const result = f.validate();
    assert.equal(result.status, 1);
    assert.match(result.stdout, /performed must be true/);
  });
}

test("READY requires completed simplification evidence for the current head", (t) => {
  const f = fixture(t);
  f.review.recommendation = "READY FOR /prepare-pr";
  Object.assign(f.review.issueValidation, { performed: true, status: "valid" });
  Object.assign(f.review.behavioralSweep, {
    performed: true,
    status: "not_applicable",
    silentDropRisk: "none",
  });
  Object.assign(f.review.simplification, {
    performed: true,
    evidence: ["Inspected the complete diff."],
  });
  assert.equal(f.validate().status, 1, "No simplification result was authored.");
  const completed = {
    performed: true,
    head,
    summary: "No further reduction: the single documentation correction is the complete fix.",
    evidence: ["Inspected the complete base-to-head diff; no unrelated hunks or added tests."],
  };
  for (const incomplete of [
    undefined,
    { ...completed, performed: false },
    { ...completed, summary: " " },
    { ...completed, evidence: [] },
    { ...completed, evidence: [" "] },
  ]) {
    f.review.simplification = incomplete;
    const rejected = f.validate();
    assert.equal(rejected.status, 1, JSON.stringify(incomplete) ?? "missing simplification");
    assert.match(rejected.stdout, /simplification/i);
  }
  f.review.simplification = completed;
  assert.equal(f.validate().status, 0);
  const rendered = cli("render", f.reviewPath);
  assert.equal(rendered.status, 0);
  assert.ok(rendered.stdout.includes(completed.summary));
  assert.ok(rendered.stdout.includes(completed.evidence[0]));

  const nextHead = "c".repeat(40);
  f.review.pr.headSha = nextHead;
  const meta = JSON.parse(readFileSync(f.metaPath, "utf8"));
  meta.headRefOid = nextHead;
  writeFileSync(f.metaPath, JSON.stringify(meta));
  const stale = f.validate();
  assert.equal(stale.status, 1);
  assert.match(stale.stdout, /simplification/i);
  f.review.simplification = {
    ...completed,
    head: nextHead,
    summary: "Removed duplicate wording; the original correction remains.",
    evidence: ["Re-inspected the changed paragraph and the complete final diff."],
  };
  assert.equal(f.validate().status, 0);
});

const docsMissingViolation =
  "Invalid recommendation in .local/review.json: READY FOR /prepare-pr requires docs!=missing; update the user docs or set docs=not_applicable";

function readyReview(t) {
  const f = fixture(t);
  f.review.recommendation = "READY FOR /prepare-pr";
  Object.assign(f.review.issueValidation, { performed: true, status: "valid" });
  Object.assign(f.review.behavioralSweep, {
    performed: true,
    status: "not_applicable",
    silentDropRisk: "none",
  });
  completeSimplification(f.review);
  const prMeta = JSON.parse(readFileSync(f.metaPath, "utf8"));
  return { ...f, prMeta };
}

test("READY with docs=missing is refused with exactly the docs violation", (t) => {
  const f = readyReview(t);
  f.review.docs = "missing";
  assert.deepEqual(validateReviewArtifacts({ review: f.review, prMeta: f.prMeta }), [
    docsMissingViolation,
  ]);
  const result = f.validate();
  assert.equal(result.status, 1);
  assert.equal(result.stdout, `${docsMissingViolation}\n1 artifact violations\n`);
});

test("READY with docs=up_to_date or not_applicable still passes", (t) => {
  const f = readyReview(t);
  for (const docs of ["up_to_date", "not_applicable"]) {
    f.review.docs = docs;
    assert.deepEqual(validateReviewArtifacts({ review: f.review, prMeta: f.prMeta }), [], docs);
  }
});

test("a non-READY review may still record docs=missing", (t) => {
  const f = readyReview(t);
  f.review.docs = "missing";
  for (const recommendation of ["NEEDS WORK", "NEEDS DISCUSSION", "NOT USEFUL (CLOSE)"]) {
    f.review.recommendation = recommendation;
    assert.deepEqual(
      validateReviewArtifacts({ review: f.review, prMeta: f.prMeta }),
      [],
      recommendation,
    );
  }
});

test("READY with an absent or invalid docs value reports only the docs field error", (t) => {
  const f = readyReview(t);
  delete f.review.docs;
  assert.deepEqual(validateReviewArtifacts({ review: f.review, prMeta: f.prMeta }), [
    "Invalid docs status in .local/review.json: docs must be a string",
  ]);
  f.review.docs = "skipped";
  assert.deepEqual(validateReviewArtifacts({ review: f.review, prMeta: f.prMeta }), [
    'Invalid docs status in .local/review.json: docs="skipped" (allowed: up_to_date|missing|not_applicable)',
  ]);
});

test("archived READY reviews with docs=missing keep their original interpretation", (t) => {
  const f = readyReview(t);
  f.review.docs = "missing";
  const bytes = JSON.stringify(f.review);
  assert.deepEqual(
    validateReviewArtifacts({
      review: f.review,
      prMeta: f.prMeta,
      requireSimplification: false,
      requireDocsUpdate: false,
    }),
    [],
  );
  assert.equal(JSON.stringify(f.review), bytes);
});

test("retained legacy READY evidence stays readable without approving a current assessment", (t) => {
  const f = fixture(t);
  f.review.recommendation = "READY FOR /prepare-pr";
  Object.assign(f.review.issueValidation, { performed: true, status: "valid" });
  Object.assign(f.review.behavioralSweep, {
    performed: true,
    status: "not_applicable",
    silentDropRisk: "none",
  });
  delete f.review.simplification;
  const bytes = JSON.stringify(f.review);
  const prMeta = JSON.parse(readFileSync(f.metaPath, "utf8"));
  assert.deepEqual(
    validateReviewArtifacts({ review: f.review, prMeta, requireSimplification: false }),
    [],
  );
  assert.equal(JSON.stringify(f.review), bytes);
  assert.equal(f.validate().status, 1);
  assert.match(f.validate().stdout, /simplification/i);
  assert.notEqual(
    validateReviewArtifacts({
      review: f.review,
      prMeta: { ...prMeta, headRefOid: "c".repeat(40) },
      requireSimplification: false,
    }).length,
    0,
  );
});

for (const { field, allowed, assign } of [
  {
    field: "recommendation",
    allowed: "READY FOR /prepare-pr|NEEDS WORK|NEEDS DISCUSSION|NOT USEFUL (CLOSE)",
    assign: (review, value) => {
      review.recommendation = value;
    },
  },
  {
    field: "findings[0].severity",
    allowed: "BLOCKER|IMPORTANT|NIT",
    assign: (review, value) => {
      review.findings = [
        { id: "F1", severity: value, title: "Regression", area: "input", fix: "Handle input" },
      ];
    },
  },
  {
    field: "nitSweep.status",
    allowed: "none|has_nits",
    assign: (review, value) => {
      review.nitSweep = { performed: true, status: value, summary: "No nits." };
    },
  },
  {
    field: "issueValidation.source",
    allowed: "linked_issue|pr_body|both",
    assign: (review, value) => {
      review.issueValidation.source = value;
    },
  },
  {
    field: "issueValidation.status",
    allowed: "valid|unclear|invalid|already_fixed_on_main",
    assign: (review, value) => {
      review.issueValidation.status = value;
    },
  },
  {
    field: "behavioralSweep.status",
    allowed: "pass|needs_work|not_applicable",
    assign: (review, value) => {
      review.behavioralSweep.status = value;
    },
  },
  {
    field: "behavioralSweep.silentDropRisk",
    allowed: "none|present|unknown",
    assign: (review, value) => {
      review.behavioralSweep.silentDropRisk = value;
    },
  },
  {
    field: "tests.result",
    allowed: "pass|fail|not_run",
    assign: (review, value) => {
      review.tests.result = value;
    },
  },
  {
    field: "docs",
    allowed: "up_to_date|missing|not_applicable",
    assign: (review, value) => {
      review.docs = value;
    },
  },
  {
    field: "changelog",
    allowed: "required|not_required",
    assign: (review, value) => {
      review.changelog = value;
    },
  },
]) {
  test(`rejects an annotated enum with the exact field and accepted values: ${field}`, (t) => {
    const f = fixture(t);
    const annotated = `${allowed.split("|")[0]} (allowed: ${allowed})`;
    assign(f.review, annotated);
    const result = f.validate();
    assert.equal(result.status, 1);
    assert.ok(
      result.stdout.includes(`${field}=${JSON.stringify(annotated)} (allowed: ${allowed})`),
      result.stdout,
    );
    assert.match(result.stdout, /1 artifact violations/);
  });
}

test("a partial nit sweep on a fresh template names how to fix it", (t) => {
  const f = fixture(t);
  f.review.nitSweep = { performed: true, status: "none" };
  const result = f.validate();
  assert.equal(result.status, 1);
  assert.deepEqual(result.stdout.trimEnd().split("\n"), [
    'Invalid nit sweep summary in .local/review.json: nitSweep.summary must be a non-empty string describing the sweep result (for example "No nits."); remove nitSweep if no nit sweep was performed',
    "1 artifact violations",
  ]);
  delete f.review.nitSweep;
  assert.equal(f.validate().status, 0);
});

test("empty required summaries and missing finding severity remain invalid", (t) => {
  const f = fixture(t);
  f.review.issueValidation.summary = "";
  f.review.behavioralSweep.summary = " ";
  f.review.nitSweep = { performed: true, status: "none", summary: "" };
  f.review.findings = [{ id: "F1", title: "Regression", area: "input", fix: "Handle input" }];
  const result = f.validate();
  assert.equal(result.status, 1);
  for (const field of ["issueValidation.summary", "behavioralSweep.summary", "nitSweep.summary"]) {
    assert.ok(result.stdout.includes(`${field} must be a non-empty string`), result.stdout);
  }
  assert.ok(
    result.stdout.includes("findings[0].severity=null (allowed: BLOCKER|IMPORTANT|NIT)"),
    result.stdout,
  );
  assert.match(result.stdout, /4 artifact violations/);
});

test("JSON owns rendering and optional nit evidence remains validated", (t) => {
  const f = fixture(t);
  completeSimplification(f.review);
  f.review.recommendation = "READY FOR /prepare-pr";
  Object.assign(f.review.issueValidation, {
    performed: true,
    status: "valid",
    summary: "Confirmed bug.",
  });
  Object.assign(f.review.behavioralSweep, {
    performed: true,
    status: "not_applicable",
    silentDropRisk: "none",
  });
  assert.equal(f.validate().status, 0);
  writeFileSync(join(f.root, "review.md"), "Obsolete foreign verdict");
  const rendered = cli("render", f.reviewPath);
  assert.equal(rendered.status, 0);
  assert.match(rendered.stdout, /Confirmed bug/);
  assert.doesNotMatch(rendered.stdout, /Obsolete|A\) TL;DR|Optional nits/);
  f.review.nitSweep = { performed: true, status: "has_nits", summary: "Missing findings" };
  assert.equal(f.validate().status, 1);
  f.review.nitSweep = { performed: true, status: "none", summary: "No nits" };
  assert.equal(f.validate().status, 0);
  f.review.pr.number = 43;
  assert.equal(f.validate().status, 1);
});

test("substantive findings and runtime proof still gate READY", (t) => {
  const f = fixture(t, true);
  completeSimplification(f.review);
  f.review.recommendation = "READY FOR /prepare-pr";
  Object.assign(f.review.issueValidation, { performed: true, status: "valid" });
  Object.assign(f.review.behavioralSweep, {
    performed: true,
    status: "pass",
    silentDropRisk: "none",
    branches: [{ path: "src/example.ts", decision: "empty input", outcome: "explicit error" }],
  });
  f.review.tests = { result: "pass", ran: ["targeted regression"], gaps: [] };
  assert.equal(f.validate().status, 0);
  f.review.findings.push({
    id: "F1",
    severity: "IMPORTANT",
    title: "Regression",
    area: "input",
    fix: "Handle empty input",
  });
  assert.equal(f.validate().status, 1);
  f.review.findings = [];
  f.review.behavioralSweep.branches = [];
  assert.equal(f.validate().status, 1);
  f.review.tests.result = "fail";
  assert.match(f.validate().stdout, /passing tests/);
});

test("investigated local failures retain failed proof and gate READY on complete evidence", (t) => {
  const f = fixture(t, true);
  completeSimplification(f.review);
  f.review.recommendation = "READY FOR /prepare-pr";
  Object.assign(f.review.issueValidation, { performed: true, status: "valid" });
  Object.assign(f.review.behavioralSweep, {
    performed: true,
    status: "pass",
    silentDropRisk: "none",
    branches: [{ path: "src/example.ts", decision: "empty input", outcome: "explicit error" }],
  });
  f.review.tests = {
    result: "fail",
    ran: ["original live command failed; one diagnostic replay passed"],
    gaps: ["The original failure remains unexplained."],
    investigatedLocalFailures: {
      head,
      failures: [
        {
          failure: "The unchanged live command returned an incomplete reply.",
          reproductionAttempts: ["One same-head diagnostic replay returned the complete reply."],
          evidence: ["Original failure log and replay trace in the PR."],
          remainingUncertainty: "The replay did not establish a cause or prove a fix.",
        },
      ],
    },
  };
  const accepted = f.validate();
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  const rendered = cli("render", f.reviewPath);
  assert.equal(rendered.status, 0);
  assert.match(rendered.stdout, /Tests: fail/);
  assert.match(rendered.stdout, /Unresolved local test failures/);
  assert.ok(rendered.stdout.includes(head));
  const failure = f.review.tests.investigatedLocalFailures.failures[0];
  for (const text of [
    failure.failure,
    ...failure.reproductionAttempts,
    ...failure.evidence,
    failure.remainingUncertainty,
  ]) {
    assert.ok(rendered.stdout.includes(text), rendered.stdout);
  }

  const valid = structuredClone(f.review);
  for (const mutate of [
    (review) => {
      review.tests.result = "pass";
    },
    (review) => {
      review.tests.result = "not_run";
    },
    (review) => {
      review.tests.investigatedLocalFailures.head = "c".repeat(40);
    },
    (review) => {
      review.tests.investigatedLocalFailures = null;
    },
    (review) => {
      review.tests.investigatedLocalFailures.failures = [];
    },
    (review) => {
      review.tests.investigatedLocalFailures.failures = [null];
    },
    (review) => {
      review.tests.investigatedLocalFailures.failures[0].failure = " ";
    },
    (review) => {
      review.tests.investigatedLocalFailures.failures[0].reproductionAttempts = [];
    },
    (review) => {
      review.tests.investigatedLocalFailures.failures[0].reproductionAttempts = [""];
    },
    (review) => {
      review.tests.investigatedLocalFailures.failures[0].evidence = [];
    },
    (review) => {
      review.tests.investigatedLocalFailures.failures[0].evidence = [""];
    },
    (review) => {
      review.tests.investigatedLocalFailures.failures[0].remainingUncertainty = " ";
    },
  ]) {
    Object.assign(f.review, structuredClone(valid));
    mutate(f.review);
    const rejected = f.validate();
    assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
    assert.match(rejected.stdout, /Invalid investigated local failures/);
  }
  Object.assign(f.review, structuredClone(valid));
  f.review.findings.push({
    id: "F1",
    severity: "IMPORTANT",
    title: "Regression",
    area: "input",
    fix: "Handle input",
  });
  assert.match(f.validate().stdout, /cannot include BLOCKER or IMPORTANT findings/);
  f.review.findings = [];
  f.review.behavioralSweep.status = "needs_work";
  assert.match(f.validate().stdout, /requires behavioralSweep.status/);
});

test(
  "native preflight rejects locally and never evaluates metadata shell code",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture(t);
    const owner = join(f.root, "repo");
    mkdirSync(owner);
    const git = (...args) => execFileSync("git", ["-C", owner, ...args], { stdio: "pipe" });
    git("init", "-b", "main");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    );
    const worktree = join(owner, ".worktrees/pr-42");
    git("worktree", "add", "-b", "pr-42", worktree);
    const local = join(worktree, ".local");
    mkdirSync(local);
    const marker = join(f.root, "must-not-execute");
    writeFileSync(join(local, "pr-meta.env"), `touch '${marker}'\n`);
    writeFileSync(join(local, "pr-meta.json"), readFileSync(f.metaPath));
    const run = (invocation) =>
      spawnSync(
        "/bin/bash",
        [
          "-c",
          `
set -euo pipefail
canonical_repo_root="$1"
script_parent_dir="$2"
repo_root() { printf '%s\\n' "$canonical_repo_root"; }
source "$2/pr-lib/common.sh"
source "$2/pr-lib/review.sh"
review_guard() { echo FRESH_GUARD; return 42; }
pr_gh_plain() { echo UNEXPECTED_AUTH; return 43; }
${invocation}
`,
          "fixture",
          owner,
          scripts,
        ],
        { cwd: owner, encoding: "utf8" },
      );
    writeFileSync(join(local, "review.json"), "invalid JSON");
    let result = run("review_validate_artifacts 42");
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /FRESH_GUARD|UNEXPECTED_AUTH/);
    writeFileSync(join(local, "review.json"), JSON.stringify(f.review));
    result = run("review_artifact_preflight 42 true");
    assert.equal(result.status, 1);
    assert.match(result.stdout, /requires a validated READY/);
    result = run("review_validate_artifacts 42");
    assert.equal(result.status, 1);
    assert.match(result.stdout, /FRESH_GUARD/);
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(join(local, "review.md")), false);
    assert.equal(git("branch", "--show-current").toString().trim(), "main");

    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("config", "commit.gpgsign", "false");
    const operation = join(f.root, "operation.sh");
    for (const [invocation, contents] of [
      ["review_validate_artifacts 42", "invalid JSON"],
      ["prepare_init 42", JSON.stringify(f.review)],
      ["prepare_init 42 '' correction", JSON.stringify(f.review)],
    ]) {
      writeFileSync(join(local, "review.json"), contents);
      writeFileSync(
        operation,
        `#!/bin/bash
set -euo pipefail
canonical_repo_root="$REVIEW_FIXTURE_OWNER"
repo_root() { printf '%s\\n' "$REVIEW_FIXTURE_OWNER"; }
script_parent_dir="$REVIEW_FIXTURE_SCRIPTS"
source "$script_parent_dir/pr-lib/worktree.sh"
source "$script_parent_dir/pr-lib/operation-lock.sh"
source "$script_parent_dir/pr-lib/common.sh"
source "$script_parent_dir/pr-lib/review.sh"
source "$script_parent_dir/pr-lib/prepare-core.sh"
acquire_pr_operation_lock 42
begin_pr_operation_validation_phase
review_guard() { echo UNEXPECTED_GUARD; return 43; }
${invocation} || exit 1
`,
      );
      chmodSync(operation, 0o755);
      const supervised = spawnSync(
        process.execPath,
        [join(scripts, "pr-lib/process-group-runner.mjs"), owner, operation],
        {
          cwd: owner,
          encoding: "utf8",
          timeout: 15000,
          env: { ...process.env, REVIEW_FIXTURE_OWNER: owner, REVIEW_FIXTURE_SCRIPTS: scripts },
        },
      );
      assert.equal(supervised.status, 1, supervised.stdout + supervised.stderr);
      assert.doesNotMatch(supervised.stdout, /UNEXPECTED_GUARD/);
      assert.doesNotMatch(supervised.stderr, /Retaining the operation lock/);
      assert.equal(
        git("for-each-ref", "--format=%(refname)", "refs/openclaw/pr-operation-locks").toString(),
        "",
      );
    }
  },
);

function correctionFixture(t, incomingPaths = ["docs/incoming.md"]) {
  const root = mkdtempSync(join(tmpdir(), "pr-correction-paths-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    OPENCLAW_PR_GIT: "",
    GIT_EXEC: "",
  };
  const git = (args, input) =>
    execFileSync("git", args, { cwd: root, env, input, encoding: "utf8" });
  git(["init", "-q", "-b", "topic"]);
  git(["config", "commit.gpgSign", "false"]);
  git(["config", "core.protectNTFS", "false"]);
  git(["config", "core.hooksPath", process.platform === "win32" ? "NUL" : "/dev/null"]);
  mkdirSync(join(root, ".local"));
  writeFileSync(join(root, ".gitignore"), ".local/\n");
  git(["add", ".gitignore"]);
  git(["commit", "-qm", "incoming"]);
  const incoming = git(["rev-parse", "HEAD"]).trim();
  const review = JSON.parse(cli("template", "42", incoming).stdout);
  review.findings = [
    { id: "F1", severity: "IMPORTANT", title: "Fix behavior", area: "paths", fix: "Correct it" },
  ];
  const incomingFiles = {
    "review.json": JSON.stringify(review),
    "pr-meta.json": JSON.stringify({
      number: 42,
      headRefOid: incoming,
      files: incomingPaths.map((path) => ({ path })),
    }),
  };
  for (const [name, bytes] of Object.entries(incomingFiles)) {
    writeFileSync(join(root, ".local", name), bytes);
  }
  const jsonOid = git(["hash-object", "--no-filters", ".local/review.json"]).trim();
  const commitPaths = (paths) => {
    const blob = git(["hash-object", "-w", "--stdin"], "fixture\n").trim();
    git(
      ["update-index", "-z", "--index-info"],
      paths.map((path) => `100644 ${blob}\t${path}\0`).join(""),
    );
    git(["commit", "-qm", "correction"]);
    git(["sparse-checkout", "set", "--no-cone", "/.gitignore"]);
  };
  const run = (command, envOverrides = {}) =>
    spawnSync(
      process.execPath,
      [
        join(scripts, "pr-lib/correction-review.mjs"),
        command,
        "42",
        incoming,
        git(["rev-parse", "HEAD"]).trim(),
        jsonOid,
      ],
      { cwd: root, env: { ...env, ...envOverrides }, encoding: "utf8" },
    );
  const approve = (runtime = false) => {
    const path = join(root, ".local/correction-review.json");
    const correction = JSON.parse(readFileSync(path, "utf8"));
    correction.recommendation = "READY FOR /prepare-pr";
    completeSimplification(correction);
    correction.findings = [];
    Object.assign(correction.issueValidation, { performed: true, status: "valid" });
    Object.assign(correction.behavioralSweep, {
      performed: true,
      status: runtime ? "pass" : "not_applicable",
      silentDropRisk: "none",
      branches: runtime
        ? [{ path: "ui/last-雪\n\tfile.ts", decision: "changed", outcome: "verified" }]
        : [],
    });
    correction.tests = { result: "pass", ran: ["regression fixture"], gaps: [] };
    correction.correction.resolvedFindings[0].resolution = "Verified corrected behavior.";
    writeFileSync(path, JSON.stringify(correction));
  };
  const assertIncomingUnchanged = () => {
    for (const [name, bytes] of Object.entries(incomingFiles)) {
      assert.equal(readFileSync(join(root, ".local", name), "utf8"), bytes);
    }
  };
  return { root, git, incoming, commitPaths, run, approve, assertIncomingUnchanged };
}

test("retained legacy proof authorization preserves bytes without authorizing new publication", (t) => {
  const f = correctionFixture(t);
  f.commitPaths(["docs/fix.md"]);
  assert.equal(f.run("init").status, 0);
  f.approve();
  const reviewPath = join(f.root, ".local/correction-review.json");
  const review = JSON.parse(readFileSync(reviewPath, "utf8"));
  const candidate = review.pr.headSha;
  delete review.simplification;
  review.recommendation = "NEEDS WORK";
  review.findings = [
    {
      id: "F1",
      severity: "IMPORTANT",
      title: "Published proof remains",
      area: "docs/fix.md",
      fix: "Exercise the published candidate",
    },
  ];
  review.correction.resolvedFindings[0].resolution = "";
  review.correction.proofPublication = {
    version: 1,
    kind: "published-candidate-proof",
    headSha: candidate,
    treeOid: f.git(["rev-parse", candidate + "^{tree}"]).trim(),
    workflowSource: f.incoming,
    workflowBinding: f.incoming,
    expectedHostedHead: f.incoming,
    pendingFindings: [{ id: "F1", evidence: "Published candidate proof is still required." }],
  };
  const bytes = JSON.stringify(review);
  writeFileSync(reviewPath, bytes);
  const jsonOid = f.git(["hash-object", "--no-filters", ".local/review.json"]).trim();
  const params = {
    review,
    prMeta: { number: 42, headRefOid: candidate, files: [{ path: "docs/fix.md" }] },
    findings: review.findings,
    incoming: f.incoming,
    head: candidate,
    jsonOid,
    incomingCopyOid: jsonOid,
    forProof: true,
    source: f.incoming,
    workflowBinding: f.incoming,
    reviewOid: f.git(["hash-object", "--no-filters", reviewPath]).trim(),
  };
  const owner = pathToFileURL(join(scripts, "pr-lib/correction-review-policy.mjs")).href;
  const run = (options) =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import {readFileSync} from "node:fs"; import {validateCorrectionReview} from ${JSON.stringify(owner)};
validateCorrectionReview(JSON.parse(readFileSync(0, "utf8")));`,
      ],
      { cwd: f.root, input: JSON.stringify({ ...params, ...options }), encoding: "utf8" },
    );
  const retained = run({ requireSimplification: false });
  assert.equal(retained.status, 0, retained.stdout + retained.stderr);
  const current = run({});
  assert.equal(current.status, 1);
  assert.match(current.stderr, /simplification/i);
  assert.equal(readFileSync(reviewPath, "utf8"), bytes);
  assert.equal(f.git(["rev-parse", "HEAD"]).trim(), candidate);
});

test("correction review accepts Git path output above 1 MiB without dropping the final runtime path", (t) => {
  const f = correctionFixture(t);
  const directory = "d".repeat(80);
  const paths = Array.from({ length: 12000 }, (_, i) => `docs/${directory}/${i}.md`);
  paths.push("ui/last-雪\n\tfile.ts");
  f.commitPaths(paths);
  assert.ok(Buffer.byteLength(`${paths.join("\0")}\0`) > 1024 * 1024);
  assert.throws(() => f.git(["diff", "--name-only", "-z", f.incoming, "HEAD"]), {
    code: "ENOBUFS",
  });
  const initialized = f.run("init");
  assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);
  f.approve();
  const validated = f.run("validate");
  assert.equal(validated.status, 1, validated.stdout + validated.stderr);
  assert.match(validated.stderr, /runtime file changes require/);
  f.approve(true);
  const accepted = f.run("validate");
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  assert.match(accepted.stdout, /READY FOR \/prepare-pr/);
  f.assertIncomingUnchanged();
});

for (const incomingRuntime of [false, true]) {
  test(`correction review preserves NUL path boundaries and incoming scope, runtime=${incomingRuntime}`, (t) => {
    const f = correctionFixture(t, [incomingRuntime ? "src/incoming.ts" : "docs/incoming.md"]);
    f.commitPaths(["docs/line\nsrc/not-a-separate-path.ts", 'docs/ space\t"\\雪.md']);
    const initialized = f.run("init");
    assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);
    f.approve();
    const result = f.run("validate");
    assert.equal(result.status, incomingRuntime ? 1 : 0, result.stdout + result.stderr);
    if (incomingRuntime) {
      assert.match(result.stderr, /runtime file changes require/);
    } else {
      assert.match(result.stdout, /READY FOR \/prepare-pr/);
    }
    f.assertIncomingUnchanged();
  });
}

test("correction review refuses READY with docs=missing through the CLI", (t) => {
  const f = correctionFixture(t);
  f.commitPaths(["docs/fix.md"]);
  const initialized = f.run("init");
  assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);
  f.approve();
  const path = join(f.root, ".local/correction-review.json");
  const correction = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...correction, docs: "missing" }));
  const refused = f.run("validate");
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /READY FOR \/prepare-pr requires docs!=missing/);
  writeFileSync(path, JSON.stringify({ ...correction, docs: "up_to_date" }));
  const accepted = f.run("validate");
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  f.assertIncomingUnchanged();
});

test(
  "correction review rejects a failed path query without writing review artifacts",
  {
    skip: process.platform === "win32",
  },
  (t) => {
    const f = correctionFixture(t);
    f.commitPaths(["docs/fix.md"]);
    const selectedGit = join(f.root, ".local", "git-query-error");
    writeFileSync(
      selectedGit,
      `#!/bin/sh
if [ "$1" = diff ]; then
  for arg in "$@"; do
    if [ "$arg" = --name-only ]; then
      printf 'docs/partial.md\\0'
      echo 'fixture changed-path failure' >&2
      exit 73
    fi
  done
fi
exec git "$@"
`,
      { mode: 0o755 },
    );
    const result = f.run("init", { OPENCLAW_PR_GIT: selectedGit });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /fixture changed-path failure/);
    assert.equal(existsSync(join(f.root, ".local/correction-review.json")), false);
    assert.equal(existsSync(join(f.root, ".local/correction-incoming-review.json")), false);
    f.assertIncomingUnchanged();
  },
);
