import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { collectRollupContexts, type RollupCheck } from "../../scripts/lib/watch-pr-ci-rollup.mts";
import {
  classifyRollup,
  classifyRunAttachment,
  parseArgs,
  pollUntilDeadline,
  selectRunAfter,
} from "../../scripts/watch-pr-ci.mts";
import { withTempDir } from "../../src/test-utils/temp-dir.js";
import placeholderFixture from "../fixtures/watch-pr-ci-queued-placeholder.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { runWatcher, sha } from "./watch-pr-ci.test-support.js";

// Native Node replays share compiled code, never module state or Bun's cache-disable policy.
// Remove the file-local cache only after all replay children exit.
const nodeCompileCache = useAutoCleanupTempDirTracker(afterAll).make("openclaw-watch-node-cache-");

function expectRun(
  result: Awaited<ReturnType<typeof runWatcher>>,
  status: number,
  present: string,
  absent?: string,
) {
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(status);
  expect(result.stdout).toContain(present);
  if (absent !== undefined) {
    expect(result.stdout).not.toContain(absent);
  }
}

function parseCalls(text: string): string[][] {
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

function readCalls(file: string) {
  return parseCalls(readFileSync(file, "utf8"));
}
function ghProgram(callsPath: string, body: string) {
  return `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const callsPath = ${JSON.stringify(callsPath)};
const calls = fs.readFileSync(callsPath, "utf8").trim().split("\\n").filter(Boolean).map(JSON.parse);
fs.appendFileSync(callsPath, JSON.stringify(args) + "\\n");
let value;
${body}
if (args.includes("--include")) process.stdout.write("HTTP/2 200 OK\\r\\n\\r\\n");
console.log(JSON.stringify(value));
`;
}
async function replayGh(
  body: string,
  options: {
    fixture?: unknown;
    head?: string;
    args?: string[];
    clock?: Parameters<typeof runWatcher>[3];
  } = {},
) {
  return withTempDir("openclaw-watch-pr-ci-replay-", async (root) => {
    const callsPath = join(root, "calls.jsonl");
    writeFileSync(callsPath, "");
    const result = await runWatcher(
      ghProgram(callsPath, `const fixture = ${JSON.stringify(options.fixture)};\n${body}`),
      options.head ?? sha,
      options.args ?? ["--timeout", "1"],
      options.clock,
      { NODE_COMPILE_CACHE: nodeCompileCache, NODE_DISABLE_COMPILE_CACHE: undefined },
    );
    const callText = readFileSync(callsPath, "utf8");
    return { ...result, callText, calls: parseCalls(callText) };
  });
}
function contextPage(nodes: RollupCheck[], state = "FAILURE") {
  return {
    state,
    contexts: {
      totalCount: nodes.length,
      nodes,
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  };
}
function requiredFailure() {
  return contextPage([{ kind: "StatusContext", context: "new required check", state: "FAILURE" }]);
}
function placeholder() {
  const fixture = structuredClone(placeholderFixture);
  const rollup = fixture.graphql.data.repository.pullRequest.statusCheckRollup;
  return { fixture, rollup, contexts: rollup.contexts };
}
function queuedCheck(contexts: ReturnType<typeof placeholder>["contexts"]) {
  const check = contexts.nodes.find((entry) => entry.databaseId === 98802098786);
  assert(check);
  return check;
}
function refreshedPlaceholder(fixture: typeof placeholderFixture) {
  const afterAliasScan = structuredClone(fixture.graphql);
  const pr = afterAliasScan.data.repository.pullRequest;
  pr.state = "OPEN";
  return { afterAliasScan, pr, contexts: pr.statusCheckRollup.contexts };
}
function expectBlocked(
  result: Awaited<ReturnType<typeof runWatcher>>,
  status = 16,
  green = "GREEN",
) {
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(status);
  expect(result.stdout).not.toContain(green);
}

async function replayPlaceholder(
  fixture = structuredClone(placeholderFixture),
  evidence: {
    runSnapshots?: unknown[];
    runViewSnapshots?: unknown[];
    jobPages?: unknown[];
    directJobs?: unknown[];
    merged?: boolean;
    watchTimeout?: number;
    delayFirstAlias?: boolean;
    clock?: "poll" | "wall";
    afterAliasScan?: unknown;
    rest?: boolean;
  } = {},
) {
  // The live capture is merged. Only lifecycle is reopened for the historical watch.
  if (!evidence.merged) {
    fixture.graphql.data.repository.pullRequest.state = "OPEN";
  }
  const result = await replayGh(
    `
const runPath = "repos/openclaw/openclaw/actions/runs/33155056361";
const scanned = calls.some((call) => call[1]?.startsWith("repos/openclaw/openclaw/actions/jobs/"));
const currentGraphql = scanned && fixture.afterAliasScan !== undefined ? fixture.afterAliasScan : fixture.graphql;
if (args[0] === "browse") {
  console.log("https://github.com/openclaw/openclaw");
  process.exit(0);
}
else if (args.includes("repos/openclaw/openclaw/pulls/42")) {
  const pr = currentGraphql.data.repository.pullRequest;
  value = {
    state: pr.state === "MERGED" ? "closed" : pr.state.toLowerCase(),
    merged_at: pr.state === "MERGED" ? "2026-09-19T00:00:00Z" : null,
    mergeable: pr.mergeable === "MERGEABLE" ? true : pr.mergeable === "CONFLICTING" ? false : null,
    head: { sha: pr.headRefOid },
  };
}
else if (args[0] === "run" && args[1] === "view") {
  const reads = calls.filter((call) => call[0] === "run" && call[1] === "view").length;
  value = fixture.runViewSnapshots?.[Math.min(reads, fixture.runViewSnapshots.length - 1)] ?? fixture.run;
}
else if (args[0] === "api" && args[1] === "graphql") {
  if (fixture.rest) {
    console.error("gh: API rate limit exceeded for fixture-user.");
    process.exit(1);
  }
  value = currentGraphql;
  if (args.some((arg) => arg.includes("checkRunCountsByState"))) {
    const rollup = value.data.repository.pullRequest.statusCheckRollup;
    if (rollup) rollup.contexts = {};
  }
}
else if (args[1]?.includes("/commits/") && args[1].includes("/check-runs?")) {
  const nodes = currentGraphql.data.repository.pullRequest.statusCheckRollup.contexts.nodes;
  value = { total_count: nodes.length, check_runs: nodes.map((node) => ({
    id: node.databaseId, name: node.name, status: node.status.toLowerCase(),
    conclusion: node.conclusion?.toLowerCase() ?? null,
    head_sha: fixture.run.head_sha, check_suite: { id: node.checkSuite.databaseId },
  })) };
}
else if (args[1]?.includes("/commits/") && args[1].includes("/status?")) {
  value = { sha: fixture.run.head_sha, state: "pending", total_count: 0, statuses: [] };
}
else if (args[1]?.includes("/commits/") && args[1].includes("/check-suites?")) {
  const latest_check_runs_count = currentGraphql.data.repository.pullRequest.statusCheckRollup.contexts.nodes.length;
  value = { total_count: 1, check_suites: [{ id: fixture.run.check_suite_id, head_sha: fixture.run.head_sha, status: "completed", conclusion: "success", latest_check_runs_count }] };
}
else if (args[1]?.startsWith("repos/openclaw/openclaw/actions/runs?head_sha=")) {
  value = { total_count: 1, workflow_runs: [{ ...fixture.run, event: "pull_request" }] };
}
else if (args.includes("repos/openclaw/openclaw/actions/workflows/ci.yml/runs")) value = { workflow_runs: [fixture.run] };
else if (args[1] === runPath) {
  const reads = calls.filter((call) => call[1] === runPath).length;
  value = fixture.runSnapshots?.[Math.min(reads, fixture.runSnapshots.length - 1)] ?? fixture.run;
}
else if (args[1]?.startsWith(runPath + "/attempts/3/jobs?per_page=100&page=")) {
  const page = Number(new URLSearchParams(args[1].split("?")[1]).get("page"));
  value = (fixture.jobPages ?? [fixture.jobs])[page - 1];
  if (value === undefined) throw new Error("missing attempt jobs page");
}
else if (args[1]?.startsWith("repos/openclaw/openclaw/actions/jobs/")) {
  const jobIds = ${JSON.stringify(fixture.directJobs.map((job) => job.id))};
  const jobId = Number(args[1].split("/").at(-1));
  if (fixture.delayFirstAlias && jobId === jobIds[0]) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
    fs.appendFileSync(callsPath, JSON.stringify(["slow-alias-completed"]) + "\\n");
  }
  value = fixture.directJobs[jobIds.indexOf(jobId)];
  if (value === undefined) throw new Error("missing direct job response");
}
else throw new Error("unexpected gh invocation: " + JSON.stringify(args));
`,
    {
      fixture: { ...fixture, ...evidence },
      head: placeholderFixture.run.head_sha,
      args:
        evidence.watchTimeout === undefined
          ? ["--timeout", "1"]
          : [
              "--timeout",
              String(evidence.watchTimeout),
              "--interval",
              String(evidence.watchTimeout),
            ],
      clock: evidence.clock,
    },
  );
  return { ...result, calls: result.callText };
}

function replaySummary({
  state = "PENDING",
  counts = {
    checkRunCountsByState: [{ state: "COMPLETED", count: 200 }],
    statusContextCountsByState: [{ state: "PENDING", count: 1 }],
  },
  runStatus = "in_progress",
  afterRun = {},
  detailContexts,
  supersededFailure = false,
  completeAfter = 3,
  args = ["--timeout", "3"],
}: {
  state?: string;
  counts?: Record<string, unknown>;
  runStatus?: string;
  afterRun?: Record<string, unknown>;
  detailContexts?: unknown;
  supersededFailure?: boolean;
  completeAfter?: number;
  args?: string[];
}) {
  return replayGh(
    `
const runReads = calls.filter((call) => call[0] === "run" && call[1] === "view").length;
const identity = {
  workflow_id: 10, event: "pull_request", head_sha: "${sha}",
  pull_requests: [{ number: 42, head: { sha: "${sha}" } }],
};
const pr = {
  state: "OPEN", mergeable: "MERGEABLE", headRefOid: "${sha}",
  statusCheckRollup: { state: ${JSON.stringify(state)} },
  ...(runReads >= 2 ? ${JSON.stringify(afterRun)} : {}),
};
if (args[0] === "browse") {
  console.log("https://github.com/openclaw/openclaw");
  process.exit(0);
} else if (args.includes("repos/openclaw/openclaw/pulls/42")) {
  value = { state: "open", mergeable: true, head: { sha: "${sha}" } };
} else if (args.includes("repos/openclaw/openclaw/actions/workflows/ci.yml/runs")) {
  value = { workflow_runs: [{ ...identity, id: 201, check_suite_id: 20_000 },
    ...(${supersededFailure} ? [{ ...identity, id: 100, check_suite_id: 10_000 }] : [])] };
} else if (args[0] === "run" && args[1] === "view") {
  const completed = ${runStatus === "completed"} || (${supersededFailure} && runReads >= ${completeAfter});
  value = { status: completed ? "completed" : ${JSON.stringify(runStatus)}, conclusion: completed ? "success" : null };
} else if (args[1] === "repos/openclaw/openclaw/actions/runs/100") {
  value = { ...identity, id: 100, check_suite_id: 10_000 };
} else if (args[0] === "api" && args[1] === "graphql") {
  if (args.some((arg) => arg.includes("checkRunCountsByState"))) {
    pr.statusCheckRollup.contexts = ${JSON.stringify(counts)};
  } else {
    const nodes = Array.from({ length: 200 }, (_, index) => ({
      kind: "CheckRun", databaseId: 1_000 + index, name: "old check " + index,
      status: "COMPLETED", conclusion: ${supersededFailure} && index === 0 ? "CANCELLED" : "SUCCESS",
      checkSuite: { databaseId: 10_000, workflowRun: {
        databaseId: 100, event: "pull_request", workflow: { databaseId: 10 },
      } },
    }));
    nodes.push({ kind: "StatusContext", context: "required status",
      state: ${supersededFailure} ? runReads >= ${completeAfter} ? "SUCCESS" : "PENDING" : pr.statusCheckRollup.state });
    const start = Number(args.find((arg) => arg.startsWith("cursor="))?.slice(7) ?? 0);
    const end = Math.min(start + 100, nodes.length);
    pr.statusCheckRollup.contexts = ${detailContexts !== undefined} ? ${JSON.stringify(detailContexts)} : {
      totalCount: nodes.length, nodes: nodes.slice(start, end),
      pageInfo: { hasNextPage: end < nodes.length, endCursor: end < nodes.length ? String(end) : null },
    };
  }
  value = { data: { repository: { pullRequest: pr } } };
} else {
  throw new Error("unexpected gh invocation: " + JSON.stringify(args));
}
`,
    { args },
  );
}

function restCheck(id = 1, patch: Record<string, unknown> = {}) {
  return {
    id,
    name: `check ${id}`,
    head_sha: sha,
    status: "completed",
    conclusion: "success",
    check_suite: { id: 20_000 },
    ...patch,
  };
}

function restPage(key: string, rows: unknown[], total_count = rows.length) {
  return { total_count, [key]: rows };
}
const checkPages = (...checks: unknown[]) => [restPage("check_runs", checks)];
const suitePages = (...suites: unknown[]) => [restPage("check_suites", suites)];
const runPages = (...runs: unknown[]) => [restPage("workflow_runs", runs)];
function restStatusPage(
  state: string,
  statuses: unknown[],
  total_count = statuses.length,
  head = sha,
) {
  return { sha: head, state, total_count, statuses };
}
function restSuite(id = 20_000, patch: Record<string, unknown> = {}) {
  return {
    id,
    head_sha: sha,
    status: "completed",
    conclusion: "success",
    latest_check_runs_count: 1,
    ...patch,
  };
}
function ownedCheck(
  databaseId: number,
  name: string,
  conclusion: string,
  suite: number | undefined,
  run: number,
  event: string | undefined,
): RollupCheck {
  return {
    kind: "CheckRun",
    databaseId,
    name,
    status: "COMPLETED",
    conclusion,
    checkSuite: {
      databaseId: suite,
      workflowRun: { databaseId: run, event, workflow: { databaseId: 10 } },
    },
  };
}

function replayRestRollup(
  fixture: {
    graphqlError?: string;
    checkPages?: unknown[];
    statusPages?: unknown[];
    runPages?: unknown[];
    suitePages?: unknown[];
    afterRun?: { checkPages?: unknown[]; statusPages?: unknown[]; suitePages?: unknown[] };
    afterCollection?: Record<string, unknown>;
    runStatuses?: string[];
  } = {},
) {
  return replayGh(
    `
const original = fixture;
const runReads = calls.filter((call) => call[0] === "run" && call[1] === "view").length;
const current = { ...original, ...(runReads >= 2 ? original.afterRun : {}) };
const run = { id: 201, workflow_id: 10, check_suite_id: 20_000, event: "pull_request", head_sha: "${sha}" };
const checkPages = current.checkPages ?? [{ total_count: 1, check_runs: [${JSON.stringify(restCheck())}] }];
const page = Number(new URLSearchParams(args[1]?.split("?")[1]).get("page") ?? 1);
const collected = calls.some((call) => call[1]?.includes("/check-suites?"));
if (args[0] === "browse") {
  console.log("https://github.com/openclaw/openclaw");
  process.exit(0);
} else if (args.includes("repos/openclaw/openclaw/pulls/42")) {
  value = { state: "open", merged_at: null, mergeable: true, head: { sha: "${sha}" },
    ...(collected ? current.afterCollection : {}) };
} else if (args.includes("repos/openclaw/openclaw/actions/workflows/ci.yml/runs")) {
  value = { workflow_runs: [run] };
} else if (args[0] === "run" && args[1] === "view") {
  const reads = calls.filter((call) => call[0] === "run" && call[1] === "view").length;
  const snapshots = current.runStatuses ?? ["completed"];
  const status = snapshots[Math.min(reads, snapshots.length - 1)];
  value = { status, conclusion: status === "completed" ? "success" : null };
} else if (args[1] === "graphql") {
  console.error(current.graphqlError ?? "gh: API rate limit exceeded for fixture-user.");
  process.exit(1);
} else if (args[1]?.includes("/check-runs?filter=latest&")) {
  value = checkPages[page - 1];
} else if (args[1]?.includes("/status?")) {
  value = (current.statusPages ?? [{ sha: "${sha}", state: "pending", total_count: 0, statuses: [] }])[page - 1];
} else if (args[1]?.startsWith("repos/openclaw/openclaw/actions/runs?head_sha=")) {
  value = (current.runPages ?? [{ total_count: 1, workflow_runs: [run] }])[page - 1];
} else if (args[1]?.includes("/check-suites?")) {
  const checks = checkPages.flatMap((page) => page.check_runs);
  const ids = [...new Set(checks.map((check) => check.check_suite.id))];
  value = (current.suitePages ?? [{ total_count: ids.length, check_suites: ids.map((id) => ({
    id, head_sha: "${sha}", status: "completed", conclusion: "success",
    latest_check_runs_count: checks.filter((check) => check.check_suite.id === id).length,
  })) }])[page - 1];
} else {
  throw new Error("unexpected gh invocation: " + JSON.stringify(args));
}
if (value === undefined) throw new Error("missing fixture page");
`,
    { fixture, args: ["--timeout", "3"] },
  );
}

describe("watch-pr-ci", () => {
  it("parses defaults and overrides", () => {
    expect(parseArgs(["42", sha])).toEqual({
      pr: 42,
      headSha: sha,
      repo: "openclaw/openclaw",
      attachTimeout: 900,
      timeout: undefined,
      interval: 120,
      completion: "rollup",
      once: false,
    });
    expect(
      parseArgs([
        "7",
        sha,
        ..."--repo fork/project --after 1234 --attach-timeout 30 --timeout 90 --interval 5 --completion ci-run --once".split(
          " ",
        ),
      ]),
    ).toMatchObject({
      repo: "fork/project",
      after: 1234,
      attachTimeout: 30,
      timeout: 90,
      interval: 5,
      completion: "ci-run",
      once: true,
    });
    expect(parseArgs(["1", sha.toUpperCase()]).headSha).toBe(sha);
  });

  it("rejects malformed arguments", () => {
    expect(() => parseArgs(["0", sha])).toThrow("pr-number must be a positive integer");
    expect(() => parseArgs(["1", "abc"])).toThrow("full 40-character commit SHA");
    expect(() => parseArgs(["1", sha, "--interval", "0"])).toThrow(
      "--interval must be a positive integer",
    );
    expect(() => parseArgs(["1", sha, "--after", "0"])).toThrow(
      "--after must be a positive integer",
    );
    expect(() => parseArgs(["1", sha, "--completion", "required"])).toThrow(
      "--completion must be rollup or ci-run",
    );
  });

  it("skips newer draft runs without weakening the --after boundary", () => {
    const skipped = { id: 103, conclusion: "skipped" };
    const successful = { id: 102, conclusion: "success" };

    expect(selectRunAfter([skipped, successful])).toBe(successful);
    expect(selectRunAfter([skipped, successful], 101)).toBe(successful);
    expect(selectRunAfter([skipped, successful], 102)).toBeUndefined();
    expect(selectRunAfter([skipped])).toBeUndefined();
    for (const conclusion of [null, "failure", "cancelled"]) {
      const attachable = { id: 102, conclusion };
      expect(selectRunAfter([skipped, attachable])).toBe(attachable);
    }
  });

  it.skipIf(process.platform === "win32")(
    "revalidates run status when a newer draft workflow was skipped",
    async () => {
      const result = await runWatcher(
        `#!/usr/bin/env bash
case "$1 $2" in
  "browse "*) printf 'https://github.com/openclaw/openclaw\\n' ;;
  "api --hostname")
    if [ "$4" = "repos/openclaw/openclaw/actions/runs/201" ]; then
      printf 'HTTP/2 200 OK\\r\\n\\r\\n{"id":201,"head_sha":"${sha}","run_attempt":1,"status":"completed","conclusion":"success"}\\n'
      exit 0
    fi
    if [ "$4" != "repos/openclaw/openclaw/pulls/42" ]; then exit 2; fi
    printf '{"state":"open","html_url":"https://github.com/openclaw/openclaw/pull/42","mergeable":true,"head":{"sha":"${sha}"}}\\n'
    ;;
  "api --method")
    case " $* " in
      *" per_page=1 "*) printf '{"workflow_runs":[{"id":202,"conclusion":"skipped"}]}\\n' ;;
      *) printf '{"workflow_runs":[{"id":202,"conclusion":"skipped"},{"id":201,"conclusion":"success"}]}\\n' ;;
    esac
    ;;
  "run view")
    if [ "\${OCTOPOOL_FRESH:-}" != "1" ]; then
      printf '{"status":"queued","conclusion":null}\\n'
    elif [ "$3" = "202" ]; then
      printf '{"status":"completed","conclusion":"skipped"}\\n'
    else
      printf '{"status":"completed","conclusion":"success"}\\n'
    fi
    ;;
  *) printf 'unexpected gh invocation: %s\\n' "$*" >&2; exit 2 ;;
esac
`,
        sha,
        ["--completion", "ci-run"],
        "poll",
        { OCTOPOOL_FRESH: "0" },
      );

      expectRun(result, 0, "ATTACHED run=201");
      expect(result.stdout).toContain("GREEN");
    },
  );

  it.skipIf(process.platform === "win32").each([
    {
      label: "active jobs and a failure hidden by queued run status",
      jobs: [
        { name: "tests", status: "in_progress", conclusion: "" },
        { name: "lint", status: "queued", conclusion: null },
        { name: "check-dependencies\u001b[31m\n", status: "completed", conclusion: "failure" },
      ],
      progress:
        'jobs=3 running=1 queued=1 completed=1 other=0 failing=1 failed=["check-dependencies?"]',
    },
    { label: "missing job details", jobs: undefined, progress: "jobs=unknown" },
    { label: "malformed job details", jobs: [{ name: "incomplete" }], progress: "jobs=unknown" },
  ])("reports $label without changing native completion", async ({ jobs, progress }) => {
    const result = await replayGh(
      `
if (args[0] === "browse") {
  console.log("https://github.com/openclaw/openclaw");
  process.exit(0);
} else if (args.includes("repos/openclaw/openclaw/pulls/42")) {
  value = { state: "open", html_url: "https://github.com/openclaw/openclaw/pull/42", mergeable: true, head: { sha: ${JSON.stringify(sha)} } };
} else if (args.includes("repos/openclaw/openclaw/actions/workflows/ci.yml/runs")) {
  value = { workflow_runs: [{ id: 201 }] };
} else if (args[0] === "run" && args[1] === "view") {
  value = { status: "queued", conclusion: null };
} else if (args.includes("repos/openclaw/openclaw/actions/runs/201")) {
  value = { id: 201, head_sha: "${sha}", run_attempt: 1, status: "queued", conclusion: null };
} else if (args.some(arg => arg.includes("/attempts/1/jobs?"))) {
  value = ${JSON.stringify({ total_count: jobs?.length, jobs })};
} else {
  throw new Error("unexpected gh invocation: " + JSON.stringify(args));
}
`,
      { args: ["--completion", "ci-run", "--timeout", "1"] },
    );
    expectRun(result, 16, `STATUS run=queued conclusion=pending ${progress}`);
    expect(result.stdout).toContain("TIMEOUT completion=ci-run");
    expect(result.stdout).not.toContain("\nGREEN");
    expect(result.stdout).not.toContain("\nFAILING");
  });

  type CiRunScenario = {
    label: string;
    phase: "attach" | "watch";
    patch: Record<string, unknown>;
    exitCode: number;
    output: string;
    slowPr?: boolean;
    slowQuota?: boolean;
    notifier?: boolean;
    inheritedNotifier?: boolean;
    host?: string;
  };
  function restScenario(
    label: string,
    details: Partial<Omit<CiRunScenario, "label">> = {},
  ): CiRunScenario {
    return { label, phase: "attach", patch: {}, exitCode: 0, output: "GREEN", ...details };
  }
  it.skipIf(process.platform === "win32").each<CiRunScenario>([
    ...(["attach", "watch"] as const).flatMap((phase) =>
      (
        [
          ["closed", { state: "closed" }, 10, "PR-CLOSED state=CLOSED"],
          ["moved head", { head: { sha: "b".repeat(40) } }, 11, "HEAD-MOVED"],
          [
            "conflict",
            { mergeable: false },
            phase === "attach" ? 12 : 14,
            phase === "attach" ? "CONFLICTING mergeable=" : "CONFLICTING-MID-WAIT",
          ],
        ] satisfies [string, Record<string, unknown>, number, string][]
      ).map(([label, patch, exitCode, output]) =>
        restScenario(label, { phase, patch, exitCode, output }),
      ),
    ),
    restScenario("unknown mergeability", { patch: { mergeable: null } }),
    restScenario("slow current PR read", {
      phase: "watch",
      slowPr: true,
      exitCode: 16,
      output: "TIMEOUT completion=ci-run",
    }),
    restScenario("slow quota diagnostics", {
      phase: "watch",
      slowQuota: true,
      exitCode: 16,
      output: "TIMEOUT completion=ci-run",
    }),
    restScenario("native notifier", { notifier: true }),
    restScenario("inherited notifier", { inheritedNotifier: true }),
    restScenario("enterprise port", { host: "github.enterprise.invalid:8443" }),
  ])(
    "uses REST for ci-run $phase: $label",
    async ({
      phase,
      patch,
      exitCode,
      output,
      slowPr = false,
      slowQuota = false,
      notifier = false,
      inheritedNotifier = false,
      host = "github.com",
    }) => {
      await withTempDir("openclaw-watch-pr-ci-rest-", async (root) => {
        const callsPath = join(root, "calls.jsonl");
        const repo = "fixture-owner/fixture-repo";
        const pullPath = `repos/${repo}/pulls/42`;
        const notifierPath = notifier ? join(root, "notifier") : undefined;
        const readClockPath = join(root, "read-clock");
        if (slowQuota) {
          // Charge request time independently of process startup so the diagnostic
          // gets to exercise its real child timeout, even on a busy host.
          writeFileSync(readClockPath, "0");
        }
        writeFileSync(callsPath, "");
        const result = await runWatcher(
          ghProgram(
            callsPath,
            `
if (${inheritedNotifier} && process.env.OPENCLAW_PR_LOCK_NOTIFY_FD !== undefined) throw new Error("unexpected inherited PR notifier");
const pullPath = ${JSON.stringify(pullPath)};
const reads = calls.filter((call) => call.includes(pullPath)).length;
if (${notifier} && (args[0] === "browse" || args.includes(pullPath))) fs.writeSync(3, args[0] + "\\n");
if (args[0] === "browse") {
  if (args[args.indexOf("--repo") + 1] !== ${JSON.stringify(repo)}) throw new Error("wrong repository selection");
  console.log("https://" + ${JSON.stringify(host)} + "/" + ${JSON.stringify(repo)});
  process.exit(0);
} else if (args[0] === "api" && args.includes(pullPath)) {
  if (args[args.indexOf("--hostname") + 1] !== ${JSON.stringify(host)}) throw new Error("wrong API host");
  if (args[args.indexOf("-H") + 1] !== "Cache-Control: max-age=0") throw new Error("metadata read must revalidate mutable PR state");
  if (${slowPr} && reads > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
    fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(["slow-pr-completed"]) + "\\n");
  }
  if (${slowQuota} && reads > 0) {
    fs.writeFileSync(${JSON.stringify(readClockPath)}, "500");
    console.error("HTTP 429 Too Many Requests");
    process.exit(1);
  }
  value = { state: "open", html_url: "https://" + ${JSON.stringify(host)} + "/" + ${JSON.stringify(repo)} + "/pull/42", merged_at: null, mergeable: true, head: { sha: "${sha}" },
    ...(${phase === "attach"} || reads > 0 ? ${JSON.stringify(patch)} : {}) };
} else if (${slowQuota} && args.includes("rate_limit")) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 650);
  fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(["slow-quota-completed"]) + "\\n");
  value = { resources: {} };
} else if (args.includes("repos/" + ${JSON.stringify(repo)} + "/actions/workflows/ci.yml/runs")) {
  value = { workflow_runs: [{ id: 201 }] };
} else if (args[0] === "run" && args[1] === "view") {
  value = { status: "completed", conclusion: "success" };
} else if (args.includes("repos/" + ${JSON.stringify(repo)} + "/actions/runs/201")) {
  if (args[args.indexOf("--hostname") + 1] !== ${JSON.stringify(host)}) throw new Error("wrong run API host");
  value = { id: 201, head_sha: "${sha}", run_attempt: 1, status: "completed", conclusion: "success" };
} else {
  throw new Error("unexpected gh invocation: " + JSON.stringify(args));
}
`,
          ),
          sha,
          ["--repo", repo, "--completion", "ci-run", "--timeout", "1"],
          slowQuota ? { readClock: readClockPath } : slowPr ? "wall" : "poll",
          notifier ? { OPENCLAW_PR_LOCK_NOTIFY_FD: "3" } : {},
          notifierPath,
          inheritedNotifier ? { ...process.env, OPENCLAW_PR_LOCK_NOTIFY_FD: "3" } : undefined,
        );
        expectRun(result, exitCode, output);
        const calls = readCalls(callsPath);
        expect(calls.some((args) => args[0] === "pr" || args.includes("graphql"))).toBe(false);
        expect(calls.some((args) => args.some((arg) => arg.includes("/commits/")))).toBe(false);
        if (phase === "attach" && exitCode !== 0) {
          expect(
            calls.some(
              (args) => args[0] === "run" || args.some((arg) => arg.includes("/actions/")),
            ),
          ).toBe(false);
        } else {
          expect(result.stdout).toContain("ATTACHED run=201");
        }
        expect(calls.filter((args) => args.includes(pullPath))).toHaveLength(
          phase === "attach" && exitCode !== 0 ? 1 : 2,
        );
        expect(calls.filter((args) => args[0] === "browse")).toHaveLength(1);
        if (exitCode !== 0) {
          expect(result.stdout).not.toContain("\nGREEN");
        }
        expect(calls.some((args) => args[0] === "slow-pr-completed")).toBe(false);
        expect(calls.some((args) => args[0] === "slow-quota-completed")).toBe(false);
        expect(calls.filter((args) => args.includes("rate_limit"))).toHaveLength(slowQuota ? 1 : 0);
        if (notifierPath) {
          expect(readFileSync(notifierPath, "utf8")).toBe("browse\napi\napi\n");
        }
      });
    },
  );

  // These replay groups own their CLI process, files, and polling clock per case.
  // Vitest bounds concurrent cases; real-deadline coverage stays in serial groups.
  describe.skipIf(process.platform === "win32")("summary polling", () => {
    it.concurrent.each([
      { label: "default watch", timeout: [], exitCode: 0 },
      { label: "explicit deadline", timeout: ["--timeout", "3600"], exitCode: 16 },
    ])(
      "honors the $label with a superseded failure and pending check",
      async ({ timeout, exitCode }) => {
        const result = await replaySummary({
          state: "FAILURE",
          supersededFailure: true,
          runStatus: "completed",
          completeAfter: 4,
          args: ["--interval", "1800", ...timeout],
        });
        expectRun(result, exitCode, "STATUS rollup=pending github_rollup=FAILURE pending=1");
        expect(result.stdout).toContain(exitCode === 0 ? "\nGREEN" : "\nTIMEOUT");
        expect(result.stdout.match(/ATTACHED run=201/g)).toHaveLength(1);
      },
    );

    it.concurrent.each<[string, number, Record<string, unknown>, number, number, number]>([
      ["superseded failures", 3, {}, 0, 10, 1],
      [
        "cleared failures with active CI",
        10,
        { statusCheckRollup: { state: "PENDING" } },
        16,
        8,
        2,
      ],
    ])(
      "bounds summary reads for %s",
      async (_label, completeAfter, afterRun, exitCode, reads, summaries) => {
        const result = await replaySummary({
          state: "FAILURE",
          supersededFailure: true,
          completeAfter,
          afterRun,
        });
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(exitCode);
        if (exitCode === 0) {
          expect(result.stdout.match(/STATUS rollup=pending/g)).toHaveLength(2);
          expect(result.stdout).toContain("\nGREEN");
          expect(result.calls.at(-1)).toContain("repos/openclaw/openclaw/pulls/42");
        } else {
          expect(result.stdout).not.toContain("\nGREEN");
        }
        const graphql = result.calls.filter((call) => call[1] === "graphql");
        expect(graphql).toHaveLength(reads);
        expect(
          graphql.filter((call) => call.some((arg) => arg.includes("checkRunCountsByState"))),
        ).toHaveLength(summaries);
      },
    );

    it.concurrent.each<[string, unknown]>([
      ["missing contexts", null],
      ["missing nodes", { totalCount: 0, pageInfo: { hasNextPage: false } }],
      ["missing count", { nodes: [], pageInfo: { hasNextPage: false } }],
      ["missing pagination", { totalCount: 0, nodes: [] }],
      ["no checks", { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } }],
      [
        "inconsistent count",
        {
          totalCount: 2,
          nodes: [{ kind: "StatusContext", context: "required", state: "SUCCESS" }],
          pageInfo: { hasNextPage: false },
        },
      ],
    ])("does not turn a FAILURE with %s into success", async (_label, detailContexts) => {
      const result = await replaySummary({
        state: "FAILURE",
        runStatus: "completed",
        detailContexts,
      });
      expectRun(result, 16, "rollup detail evidence is incomplete", "\nGREEN");
    });

    it.concurrent.each<[string, Record<string, unknown> | undefined, string]>([
      ["complete counts", undefined, "1"],
      ["missing counts", {}, "unknown"],
      [
        "malformed counts",
        {
          checkRunCountsByState: [{ state: "IN_PROGRESS", count: -1 }],
          statusContextCountsByState: [],
        },
        "unknown",
      ],
      [
        "zero pending counts",
        {
          checkRunCountsByState: [{ state: "COMPLETED", count: 200 }],
          statusContextCountsByState: [{ state: "SUCCESS", count: 1 }],
        },
        "0",
      ],
    ])("keeps a 201-context pending poll bounded with %s", async (_label, counts, pending) => {
      const result = await replaySummary({ counts });
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(16);
      expect(result.stdout).toContain(
        `STATUS rollup=pending github_rollup=PENDING github_pending=${pending}`,
      );
      expect(result.stdout).not.toContain("\nGREEN");
      expect(result.stdout).not.toContain("superseded=");
      const graphql = result.calls.filter((call) => call[1] === "graphql");
      expect(graphql).toHaveLength(3);
      for (const call of graphql) {
        const query = call.find((arg) => arg.startsWith("query="));
        expect(query).toContain("checkRunCountsByState");
        expect(query).toContain("statusContextCountsByState");
        expect(query).not.toMatch(/\b(?:nodes|pageInfo)\b/);
        expect(call.some((arg) => arg.startsWith("cursor="))).toBe(false);
      }
      expect(result.calls.some((call) => call[1]?.includes("/actions/runs/"))).toBe(false);
      expect(result.calls.filter((call) => call[0] === "browse")).toHaveLength(1);
    });

    it.concurrent.each<[string, Record<string, unknown>, number, string]>([
      ["unchanged success", {}, 0, "GREEN"],
      ["moved head", { headRefOid: "b".repeat(40) }, 11, "HEAD-MOVED"],
      ["closed PR", { state: "CLOSED" }, 10, "PR-CLOSED"],
      ["conflicting PR", { mergeable: "CONFLICTING" }, 14, "CONFLICTING-MID-WAIT"],
      ...["PENDING", "FAILURE"].map((state): [string, Record<string, unknown>, number, string] => [
        `same-head ${state}`,
        { statusCheckRollup: { state } },
        state === "PENDING" ? 16 : 15,
        state === "PENDING" ? "TIMEOUT" : "FAILING checks=required status",
      ]),
    ])(
      "reobserves %s after the attached run succeeds",
      async (_label, afterRun, exitCode, output) => {
        const result = await replaySummary({ state: "SUCCESS", runStatus: "completed", afterRun });
        expectRun(result, exitCode, output);
        if (exitCode !== 0) {
          expect(result.stdout).not.toContain("\nGREEN");
        } else {
          const graphql = result.calls.filter((call) => call[1] === "graphql");
          expect(graphql).toHaveLength(2);
          expect(
            graphql.every((call) => call.some((arg) => arg.includes("checkRunCountsByState"))),
          ).toBe(true);
          expect(result.calls.at(-1)?.[1]).toBe("graphql");
          expect(result.calls.some((call) => call[1]?.includes("/actions/runs/"))).toBe(false);
        }
      },
    );
  });

  describe.skipIf(process.platform === "win32")("GraphQL quota fallback", () => {
    it.concurrent("keeps REST cancellations without required markers blocking", async () => {
      const result = await replayRestRollup({
        checkPages: checkPages(restCheck(1, { conclusion: "cancelled" })),
      });
      expectRun(result, 15, "FAILING checks=check 1", "\nGREEN");
    });

    it.concurrent("stays on REST across pending polls and verifies success without retrying GraphQL", async () => {
      const result = await replayRestRollup({
        runStatuses: ["in_progress", "in_progress", "in_progress", "completed"],
        checkPages: [
          restPage(
            "check_runs",
            Array.from({ length: 100 }, (_, index) => restCheck(index + 1)),
            101,
          ),
          restPage("check_runs", [restCheck(101)], 101),
        ],
      });
      expectRun(result, 0, "\nGREEN");
      expect(result.stdout.match(/WARN GraphQL quota exhausted/g)).toHaveLength(1);
      expect(result.calls.filter((call) => call[1] === "graphql")).toHaveLength(1);
      const checks = result.calls.filter((call) => call[1]?.includes("/check-runs?"));
      expect(checks.length).toBeGreaterThanOrEqual(3);
      expect(checks.every((call) => call.includes("Cache-Control: max-age=0"))).toBe(true);
      expect(checks.some((call) => call[1]?.endsWith("page=2"))).toBe(true);
      expect(result.calls.at(-1)).toContain("repos/openclaw/openclaw/pulls/42");
      expect(result.calls.some((call) => call[1]?.includes("/actions/runs?head_sha="))).toBe(false);
    });

    it.concurrent.each([
      "gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
      "gh: Resource not accessible by integration (HTTP 403)",
      "gh: Bad Gateway (HTTP 502)",
    ])("keeps bounded GraphQL retries for %s", async (graphqlError) => {
      const result = await replayRestRollup({ graphqlError });
      expectRun(result, 16, "RETRY phase=watch", "using REST");
      expect(result.stdout).not.toContain("\nGREEN");
      expect(result.calls.filter((call) => call[1] === "graphql")).toHaveLength(3);
      expect(result.calls.some((call) => call[1]?.includes("/commits/"))).toBe(false);
    });

    it.concurrent("keeps a required failure on the second status page blocking", async () => {
      const statuses = Array.from({ length: 100 }, (_, index) => ({
        id: index + 1,
        context: `status ${index}`,
        state: "success",
      }));
      const result = await replayRestRollup({
        statusPages: [
          restStatusPage("failure", statuses, 101),
          restStatusPage(
            "failure",
            [{ id: 101, context: "last required status", state: "failure" }],
            101,
          ),
        ],
      });
      expectRun(result, 15, "FAILING checks=last required status", "\nGREEN");
      expect(result.calls.some((call) => call[1]?.endsWith("/status?per_page=100&page=2"))).toBe(
        true,
      );
    });

    it.concurrent.each(["pending", "failure"])(
      "reobserves a same-head %s status after attached-run success",
      async (state) => {
        const result = await replayRestRollup({
          afterRun: {
            statusPages: [restStatusPage(state, [{ id: 1, context: "required", state }])],
          },
        });
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(
          state === "failure" ? 15 : 16,
        );
        expect(result.stdout).not.toContain("\nGREEN");
        if (state === "failure") {
          expect(result.stdout).toContain("FAILING checks=required");
        }
      },
    );

    it.concurrent.each([
      { label: "moved head", afterCollection: { head: { sha: "b".repeat(40) } }, exitCode: 11 },
      { label: "closed PR", afterCollection: { state: "closed" }, exitCode: 10 },
      { label: "conflicting PR", afterCollection: { mergeable: false }, exitCode: 14 },
    ])("revalidates a $label after REST collection", async ({ afterCollection, exitCode }) => {
      const result = await replayRestRollup({ afterCollection });
      expectBlocked(result, exitCode, "\nGREEN");
    });

    const failedCheck = restCheck(1, { conclusion: "failure" });
    it.concurrent("keeps an unknown completed REST outcome pending", async () => {
      const result = await replayRestRollup({
        checkPages: checkPages(restCheck(1, { conclusion: "new_outcome" })),
      });
      expectRun(result, 16, "STATUS rollup=pending", "\nGREEN");
    });
    const workflow = {
      id: 201,
      workflow_id: 10,
      check_suite_id: 20_000,
      event: "pull_request",
      head_sha: sha,
    };
    it.concurrent.each([
      {
        label: "missing check page",
        checkPages: [restPage("check_runs", [restCheck()], 2), restPage("check_runs", [], 2)],
      },
      {
        label: "changed check count",
        checkPages: [
          restPage("check_runs", [restCheck()], 2),
          restPage("check_runs", [restCheck(2)], 3),
        ],
      },
      {
        label: "duplicate check identity",
        checkPages: checkPages(restCheck(), restCheck()),
      },
      {
        label: "foreign check head",
        checkPages: checkPages(restCheck(1, { head_sha: "b".repeat(40) })),
      },
      {
        label: "foreign status head",
        statusPages: [restStatusPage("success", [], 0, "b".repeat(40))],
      },
      {
        label: "duplicate status context",
        statusPages: [
          restStatusPage("success", [
            { id: 1, context: "required", state: "success" },
            { id: 2, context: "required", state: "success" },
          ]),
        ],
      },
      { label: "excess check count", checkPages: [restPage("check_runs", [], 1_001)] },
      { label: "hidden old check suites", suitePages: [restPage("check_suites", [], 1_001)] },
      ...["failure", "unknown"].map((state) => ({
        label: `contradictory ${state} status aggregate`,
        statusPages: [restStatusPage(state, [{ id: 1, context: "required", state: "success" }])],
      })),
      ...[
        { status: "queued", conclusion: null },
        { status: "completed", conclusion: "failure" },
      ].map((outcome) => ({
        label: `${outcome.status}/${outcome.conclusion} suite after successful check collection`,
        suitePages: suitePages(restSuite(20_000, outcome)),
      })),
      ...[
        { status: "queued", conclusion: null },
        { status: "completed", conclusion: "failure" },
      ].map((outcome) => ({
        label: `new ${outcome.status}/${outcome.conclusion} suite with a missing published check`,
        suitePages: suitePages(restSuite(), restSuite(30_000, outcome)),
      })),
      {
        label: "duplicate workflow identity",
        checkPages: checkPages(failedCheck),
        runPages: runPages(workflow, workflow),
      },
      {
        label: "foreign workflow head",
        checkPages: checkPages(failedCheck),
        runPages: runPages({ ...workflow, head_sha: "b".repeat(40) }),
      },
    ])(
      "rejects $label without accepting partial success",
      async ({ label: _label, ...fixture }) => {
        const result = await replayRestRollup(fixture);
        expectRun(result, 16, "RETRY phase=watch", "\nGREEN");
      },
    );

    it.concurrent.each([
      { status: "completed", conclusion: "skipped" },
      { status: "queued", conclusion: null },
    ])(
      "allows a $status empty third-party suite without inventing pending checks",
      async (outcome) => {
        const result = await replayRestRollup({
          suitePages: suitePages(
            restSuite(),
            restSuite(30_000, {
              app: { id: 34598, slug: "github-pages" },
              latest_check_runs_count: 0,
              ...outcome,
            }),
          ),
        });
        expectRun(result, 0, "\nGREEN");
      },
    );

    it.concurrent.each([
      { label: "same workflow and event", kind: "matching", exitCode: 0 },
      {
        label: "same workflow and event while active",
        kind: "matching",
        exitCode: 16,
        active: true,
      },
      { label: "another event", kind: "event", exitCode: 15 },
      { label: "missing workflow", kind: "missing", exitCode: 15 },
      { label: "ambiguous suite", kind: "ambiguous", exitCode: 15 },
    ])("preserves same-name check ownership with $label", async ({ kind, exitCode, active }) => {
      const previous = {
        ...workflow,
        id: 100,
        check_suite_id: 10_000,
        event: kind === "event" ? "push" : "pull_request",
      };
      const runs = [
        workflow,
        ...(kind === "missing" ? [] : [previous]),
        ...(kind === "ambiguous" ? [{ ...previous, id: 101 }] : []),
      ];
      const result = await replayRestRollup({
        runStatuses: active ? ["in_progress"] : undefined,
        checkPages: checkPages(
          restCheck(1, { name: "build", conclusion: "failure", check_suite: { id: 10_000 } }),
          restCheck(2, {
            name: "build",
            ...(active ? { status: "in_progress", conclusion: null } : {}),
          }),
        ),
        runPages: runPages(...runs),
      });
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(exitCode);
      expect(result.stdout).toContain(
        exitCode === 0 ? "\nGREEN" : active ? "TIMEOUT" : "FAILING checks=build",
      );
      if (active) {
        expect(result.stdout.match(/STATUS rollup=pending/g)).toHaveLength(3);
        expect(result.calls.filter((call) => call[1]?.includes("/check-runs?"))).toHaveLength(3);
        expect(
          result.calls.filter((call) => call[1]?.includes("/actions/runs?head_sha=")),
        ).toHaveLength(3);
      }
    });
  });

  describe.skipIf(process.platform === "win32")("proxy failures", () => {
    it.concurrent.each([
      ["attach", "rollup", 407, 2],
      ["watch", "ci-run", 407, 2],
      ["attach", "ci-run", 502, 13],
      ["watch", "rollup", 502, 16],
    ] as const)(
      "handles proxy failure during %s (%s, status %s)",
      async (phase, completion, status, exitCode) => {
        const error = status === 407 ? "407 Proxy Authentication Required" : "502 Bad Gateway";
        const result = await runWatcher(
          `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const marker = path.join(import.meta.dirname, "attached");
const phase = fs.existsSync(marker) ? "watch" : "attach";
if (phase === ${JSON.stringify(phase)}) {
  console.error(${JSON.stringify(error)});
  process.exit(1);
}
const args = process.argv.slice(2);
let value;
if (args[0] === "browse") {
  console.log("https://github.com/openclaw/openclaw");
  process.exit(0);
}
else if (args.includes("repos/openclaw/openclaw/pulls/42")) value = { state: "open", mergeable: true, head: { sha: "${sha}" } };
else if (args.includes("repos/openclaw/openclaw/actions/workflows/ci.yml/runs")) value = { workflow_runs: [{ id: 201 }] };
else if (args[0] === "run" && args[1] === "view") {
  fs.writeFileSync(marker, "");
  value = { status: "in_progress", conclusion: null };
}
else throw new Error("unexpected gh invocation: " + JSON.stringify(args));
console.log(JSON.stringify(value));
`,
          sha,
          ["--completion", completion, "--timeout", "1"],
        );

        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(exitCode);
        if (status === 407) {
          expect(result.stderr).toContain(`PROXY-AUTH-FAILED phase=${phase}`);
          expect(result.stderr).toContain("Restart the watcher in an active run");
          expect(result.stdout).not.toContain("RETRY");
          expect(result.stdout).not.toContain("TIMEOUT");
          expect(result.stdout).not.toContain("NO-RUN-ATTACHED");
        } else {
          expect(result.stdout).toContain(`RETRY phase=${phase}`);
          expect(result.stdout).toContain(error);
          expect(result.stderr).not.toContain("PROXY-AUTH-FAILED");
        }
      },
    );
  });

  describe.skipIf(process.platform === "win32")("optional cancellations", () => {
    it.each([
      {
        label: "optional target review",
        event: "pull_request_target",
        required: false,
        green: true,
      },
      { label: "optional old CI check", event: "pull_request", required: false, green: true },
      { label: "required review", event: "pull_request_target", required: true, green: false },
      {
        label: "unknown requirement",
        event: "pull_request_target",
        required: undefined,
        green: false,
      },
      {
        label: "optional failure",
        event: "pull_request_target",
        required: false,
        green: false,
        failure: true,
      },
      {
        label: "cancelled attached CI",
        event: "pull_request_target",
        required: false,
        green: false,
        cancelledCi: true,
      },
    ])(
      "handles $label through the native watcher",
      async ({ event, required, green, failure, cancelledCi }) => {
        const cancelled = {
          ...ownedCheck(1_000, "review", failure ? "FAILURE" : "CANCELLED", 10_000, 100, event),
          isRequired: required,
        };
        if (event === "pull_request_target") {
          cancelled.checkSuite!.workflowRun!.workflow!.databaseId = 20;
        }
        const result = await replayGh(
          `
const run = { id: 201, workflow_id: 10, check_suite_id: 20_000, event: "pull_request", head_sha: "${sha}", pull_requests: [{ number: 42, head: { sha: "${sha}" } }], status: "completed", conclusion: fixture.cancelledCi ? "cancelled" : "success" };
if (args[0] === "browse") { console.log("https://github.com/openclaw/openclaw"); process.exit(0); }
else if (args.includes("repos/openclaw/openclaw/pulls/42")) value = { state: "open", merged_at: null, mergeable: true, head: { sha: "${sha}" } };
else if (args.includes("repos/openclaw/openclaw/actions/workflows/ci.yml/runs")) value = { workflow_runs: [run] };
else if (args[0] === "run" && args[1] === "view") value = run;
else if (args[1] === "graphql") {
  const query = args.find(arg => arg.startsWith("query=")) ?? "";
  const details = calls.filter(call => call[1] === "graphql" && call.some(arg => arg.startsWith("query=") && !arg.includes("checkRunCountsByState"))).length;
  const check = { ...fixture.cancelled };
  if (!query.includes("isRequired(pullRequestNumber:$pr)")) delete check.isRequired;
  value = { data: { repository: { pullRequest: { state: "OPEN", mergeable: "MERGEABLE", headRefOid: "${sha}", statusCheckRollup: {
    state: "FAILURE", contexts: query.includes("checkRunCountsByState") ? {} : {
      totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
        check, { kind: "StatusContext", context: "required gate", state: details ? "SUCCESS" : "PENDING" },
      ],
    },
  } } } } };
} else throw new Error("unexpected gh invocation: " + JSON.stringify(args));
`,
          { fixture: { cancelled, cancelledCi }, args: ["--timeout", "3"] },
        );
        expectRun(result, green ? 0 : 15, green ? "\nGREEN" : "FAILING checks=");
        if (green) {
          expect(result.stdout).toContain("rollup=pending");
          expect(
            result.calls.some((call) =>
              call[1]?.startsWith("repos/openclaw/openclaw/actions/runs/"),
            ),
          ).toBe(false);
        }
      },
    );
  });

  describe.skipIf(process.platform === "win32")("PR run replacement ownership", () => {
    const association = (number = 42, baseRef = "main") => ({
      number,
      head: { sha },
      base: { ref: baseRef, sha: "b".repeat(40) },
    });

    type OwnershipScenario = {
      label: string;
      securityWorkflow?: boolean;
      hiddenContexts?: number;
      status?: string;
      conclusion?: string | null;
      runPatch?: Record<string, unknown>;
      successorAfterFirstRead?: Record<string, unknown>;
      previousPatch?: Record<string, unknown>;
      lastPreviousPatch?: Record<string, unknown>;
      olderRunOutsidePage?: boolean;
      oldRunCount?: number;
      expectedMetadataReads?: number;
      afterMetadata?: Record<string, unknown>;
      afterMetadataState?: string;
      rollupState?: string;
      slowMetadata?: boolean;
      slowFinalRun?: boolean;
      slowWatchPr?: boolean;
      checkSuiteId?: number | null;
      oldConclusion?: "FAILURE" | "CANCELLED" | "SUCCESS";
      checkEvent?: string;
      newCheckName?: string;
      newCheckEvent?: string | null;
      newCheckConclusion?: string;
      expectedRun?: number;
      completion?: "ci-run";
      exitCode?: number;
      output?: string;
    };
    function ownership(
      label: string,
      details: Omit<OwnershipScenario, "label"> = {},
    ): OwnershipScenario {
      return { label, ...details };
    }
    function green(label: string, details: Omit<OwnershipScenario, "label"> = {}) {
      return ownership(label, { ...details, exitCode: 0, output: "GREEN" });
    }
    function timeout(label: string, details: Omit<OwnershipScenario, "label"> = {}) {
      return ownership(label, { ...details, exitCode: 16, output: "TIMEOUT" });
    }
    function priorPage(
      label: string,
      details: Omit<OwnershipScenario, "label"> = {},
      oldRunCount = 1,
    ) {
      return ownership(`${oldRunCount === 1 ? 21 : oldRunCount}-run ${label}`, {
        olderRunOutsidePage: true,
        oldRunCount,
        ...details,
      });
    }
    function metadata(label: string, details: Omit<OwnershipScenario, "label"> = {}) {
      return priorPage(label, { expectedMetadataReads: 32, ...details }, 33);
    }

    it.each<OwnershipScenario>([
      timeout("running replacement", { status: "in_progress", conclusion: null }),
      green("successful replacement"),
      green("cancelled CodeQL matrix placeholder", {
        securityWorkflow: true,
        oldConclusion: "CANCELLED",
        newCheckName: "Security High (core-auth-secrets)",
        expectedRun: 301,
      }),
      ownership("current CodeQL matrix failure", {
        securityWorkflow: true,
        oldConclusion: "CANCELLED",
        newCheckName: "Security High (core-auth-secrets)",
        newCheckConclusion: "FAILURE",
        expectedRun: 301,
        output: "Security High (core-auth-secrets)",
      }),
      ownership("unbound CodeQL replacement", {
        securityWorkflow: true,
        oldConclusion: "CANCELLED",
        newCheckName: "Security High (core-auth-secrets)",
        runPatch: { pull_requests: [] },
        expectedRun: 301,
        output: "Security High (${{ matrix.category }})",
      }),
      ...[
        ownership("running CodeQL replacement", { status: "in_progress", conclusion: null }),
        ownership("failed CodeQL replacement", { conclusion: "failure" }),
        ownership("wrong CodeQL workflow", { runPatch: { workflow_id: 30 } }),
        ownership("wrong CodeQL head", { runPatch: { head_sha: "b".repeat(40) } }),
        ownership("wrong CodeQL event", { runPatch: { event: "workflow_dispatch" } }),
        ownership("wrong CodeQL suite", { runPatch: { check_suite_id: 999 } }),
        ownership("unbound previous CodeQL run", { previousPatch: { pull_requests: [] } }),
        ownership("incomplete CodeQL rollup", {
          hiddenContexts: 1,
          exitCode: 16,
          output: "TIMEOUT",
        }),
        ownership("unresolved CodeQL check", {
          newCheckConclusion: "UNKNOWN",
          exitCode: 16,
          output: "TIMEOUT",
        }),
      ].map((entry) =>
        Object.assign(entry, {
          securityWorkflow: true,
          oldConclusion: "CANCELLED" as const,
          newCheckName: "Security High (core-auth-secrets)",
          expectedRun: 301,
          output: entry.output ?? "Security High (${{ matrix.category }})",
        }),
      ),
      ...[32, 33].map((oldRunCount) =>
        green("CodeQL metadata progress across polls " + oldRunCount, {
          securityWorkflow: true,
          oldRunCount,
          oldConclusion: "CANCELLED",
          newCheckName: "Security High (core-auth-secrets)",
          expectedRun: 301,
        }),
      ),
      ...[
        ownership("CodeQL successor fails between polls", {
          successorAfterFirstRead: { conclusion: "failure" },
        }),
        ownership("CodeQL deferred foreign association", {
          lastPreviousPatch: { pull_requests: [association(43)] },
        }),
      ].map((entry) =>
        Object.assign(entry, {
          securityWorkflow: true,
          oldRunCount: 32,
          oldConclusion: "CANCELLED" as const,
          newCheckName: "Security High (core-auth-secrets)",
          expectedRun: 301,
          output: "FAILING checks=",
        }),
      ),
      timeout("ci-run slow final run", { completion: "ci-run", slowFinalRun: true }),
      timeout("ci-run slow watch PR read", { completion: "ci-run", slowWatchPr: true }),
      ...[33].map((oldRunCount) => ({
        label: `${oldRunCount}-run authoritative SUCCESS`,
        oldRunCount,
        olderRunOutsidePage: true,
        rollupState: "SUCCESS",
        oldConclusion: "SUCCESS" as const,
        expectedMetadataReads: 0,
        exitCode: 0,
        output: "GREEN",
      })),
      priorPage(
        "refreshed SUCCESS",
        {
          exitCode: 0,
          output: "GREEN",
          afterMetadataState: "SUCCESS",
          expectedMetadataReads: 32,
        },
        65,
      ),
      priorPage(
        "SUCCESS with failed attached run",
        {
          rollupState: "SUCCESS",
          oldConclusion: "SUCCESS",
          conclusion: "failure",
          expectedMetadataReads: 0,
          output: "FAILING checks=CI workflow (failure)",
        },
        65,
      ),
      ...[32, 33].map((count) =>
        priorPage("metadata progress", { exitCode: 0, output: "GREEN" }, count),
      ),
      priorPage(
        "deferred unknown association",
        {
          lastPreviousPatch: { pull_requests: [] },
        },
        33,
      ),
      priorPage(
        "deferred foreign association",
        {
          lastPreviousPatch: { pull_requests: [association(43)] },
        },
        33,
      ),
      metadata("independent failed check", {
        newCheckName: "new required job",
        newCheckConclusion: "FAILURE",
        output: "FAILING checks=new required job",
      }),
      metadata("new failure during metadata", {
        afterMetadata: { statusCheckRollup: requiredFailure() },
        output: "FAILING checks=new required check",
      }),
      priorPage("same-PR cancellation replacement", {
        exitCode: 0,
        output: "GREEN",
        oldConclusion: "CANCELLED",
      }),
      priorPage("unknown older association", {
        previousPatch: { pull_requests: [] },
      }),
      priorPage("foreign older association", {
        previousPatch: { pull_requests: [association(43)] },
      }),
      ...[
        ownership("wrong returned run", { previousPatch: { id: 99 } }),
        ownership("wrong returned head", { previousPatch: { head_sha: "c".repeat(40) } }),
        ownership("wrong returned suite", { previousPatch: { check_suite_id: 999 } }),
        ownership("wrong returned event", { previousPatch: { event: "pull_request_target" } }),
        ownership("wrong returned workflow", { previousPatch: { workflow_id: 20 } }),
        ownership("moved head", {
          afterMetadata: { headRefOid: "c".repeat(40) },
          exitCode: 11,
          output: "HEAD-MOVED",
        }),
        ownership("closed PR", {
          afterMetadata: { state: "CLOSED" },
          exitCode: 10,
          output: "PR-CLOSED",
        }),
        ownership("conflicting PR", {
          afterMetadata: { mergeable: false },
          exitCode: 14,
          output: "CONFLICTING-MID-WAIT",
        }),
        ownership("new failing check", {
          afterMetadata: { statusCheckRollup: requiredFailure() },
          output: "FAILING checks=new required check",
        }),
        timeout("slow metadata", { slowMetadata: true }),
        timeout("slow final run", { slowFinalRun: true }),
        timeout("running replacement", { status: "in_progress", conclusion: null }),
      ].map((entry) =>
        Object.assign(entry, { label: `21-run ${entry.label}`, olderRunOutsidePage: true }),
      ),
      green("same-PR unique cancellation replacement", {
        oldConclusion: "CANCELLED",
        newCheckName: "new matrix shard",
      }),
      ownership("unassociated unique cancellation replacement", {
        oldConclusion: "CANCELLED",
        newCheckName: "new matrix shard",
        runPatch: { pull_requests: [] },
      }),
      ownership("another PR's unique cancellation replacement", {
        oldConclusion: "CANCELLED",
        newCheckName: "new matrix shard",
        runPatch: { pull_requests: [association(43)] },
        expectedRun: 100,
      }),
      ownership("unique target cancellation with unbound newer checks", {
        oldConclusion: "CANCELLED",
        checkEvent: "pull_request_target",
        newCheckName: "new matrix shard",
      }),
      ownership("same-name replacement from a different event", {
        checkEvent: "pull_request_target",
        newCheckName: "old matrix shard",
        newCheckEvent: "pull_request",
      }),
      ownership("same-name replacement with an unknown event", {
        checkEvent: "pull_request_target",
        newCheckName: "old matrix shard",
        newCheckEvent: null,
      }),
      green("same-name same-event target replacement", {
        oldConclusion: "CANCELLED",
        checkEvent: "pull_request_target",
        newCheckName: "old matrix shard",
      }),

      ownership("failed replacement", {
        conclusion: "failure",
        output: "FAILING checks=CI workflow (failure)",
      }),
      ownership("empty replacement association", { runPatch: { pull_requests: [] } }),
      ownership("ambiguous replacement association", {
        runPatch: { pull_requests: [association(), association(43)] },
      }),
      ownership("malformed replacement association", {
        runPatch: { pull_requests: [association(), { number: "43", head: { sha } }] },
      }),
      ownership("empty prior association", { previousPatch: { pull_requests: [] } }),
      ownership("another PR's prior graph", {
        previousPatch: { pull_requests: [association(43, "release/2026.9")] },
      }),
      ownership("ambiguous prior association", {
        previousPatch: { pull_requests: [association(), association(43)] },
      }),
      ownership("different replacement event", { runPatch: { event: "workflow_dispatch" } }),
      ownership("different replacement head", { runPatch: { head_sha: "c".repeat(40) } }),
      ownership("different association head", {
        runPatch: { pull_requests: [{ ...association(), head: { sha: "c".repeat(40) } }] },
      }),
      ownership("different workflow", { runPatch: { workflow_id: 20 } }),
      ownership("missing replacement suite", { runPatch: { check_suite_id: undefined } }),
      ownership("missing prior suite", { previousPatch: { check_suite_id: undefined } }),
      ownership("mismatched prior check suite", { checkSuiteId: 999 }),
      ownership("missing prior check suite", { checkSuiteId: null }),
      green("same PR rerun after its base changed", {
        runPatch: { pull_requests: [association(42, "release/2026.9")] },
      }),
      green("existing ci-run completion policy", {
        runPatch: { pull_requests: [association(43, "release/2026.9")] },
        completion: "ci-run",
      }),
      ownership("pending ci-run completion policy", {
        status: "in_progress",
        conclusion: null,
        completion: "ci-run",
        exitCode: 16,
        output: "TIMEOUT completion=ci-run",
      }),
    ])(
      "preserves replacement ownership for $label",
      async ({
        securityWorkflow = false,
        hiddenContexts = 0,
        status = "completed",
        conclusion = "success",
        runPatch,
        successorAfterFirstRead,
        previousPatch,
        lastPreviousPatch,
        olderRunOutsidePage = false,
        oldRunCount = 1,
        expectedMetadataReads = oldRunCount,
        afterMetadata,
        afterMetadataState,
        rollupState = "FAILURE",
        slowMetadata = false,
        slowFinalRun = false,
        slowWatchPr = false,
        checkSuiteId = 10_000,
        oldConclusion = "FAILURE",
        checkEvent = "pull_request",
        newCheckName,
        newCheckEvent = checkEvent,
        newCheckConclusion = "SUCCESS",
        expectedRun = 201,
        completion,
        exitCode = 15,
        output = "FAILING checks=old matrix shard",
      }) => {
        const identity = {
          workflow_id: securityWorkflow ? 20 : 10,
          event: "pull_request",
          head_sha: sha,
          pull_requests: [association()],
        };
        const run = {
          ...identity,
          id: 201,
          check_suite_id: 20_000,
          status,
          conclusion,
          ...runPatch,
        };
        const previous = {
          ...identity,
          id: 100,
          check_suite_id: 10_000,
          status: "completed",
          conclusion: oldConclusion.toLowerCase(),
          ...previousPatch,
        };
        const previousRuns = Array.from({ length: oldRunCount }, (_, index) => ({
          ...previous,
          id: previous.id - index,
          check_suite_id:
            typeof previous.check_suite_id === "number"
              ? previous.check_suite_id - index
              : undefined,
          ...(index === oldRunCount - 1 ? lastPreviousPatch : undefined),
        }));
        const nodes = [
          ownedCheck(
            1_000,
            "old matrix shard",
            oldConclusion,
            checkSuiteId ?? undefined,
            100,
            checkEvent,
          ),
          ...(newCheckName
            ? [
                ownedCheck(
                  2_000,
                  newCheckName,
                  newCheckConclusion,
                  20_000,
                  201,
                  newCheckEvent ?? undefined,
                ),
              ]
            : []),
        ];
        if (securityWorkflow) {
          nodes[0]!.name = "Security High (${{ matrix.category }})";
          for (const check of nodes) {
            check.checkSuite!.workflowRun!.workflow!.databaseId = 20;
          }
        }
        const pr = {
          state: "OPEN",
          mergeable: true,
          headRefOid: sha,
          statusCheckRollup: contextPage(nodes, rollupState),
        };
        pr.statusCheckRollup.contexts.totalCount += hiddenContexts;
        const listedRuns =
          olderRunOutsidePage && !securityWorkflow
            ? [run, ...Array.from({ length: 19 }, (_, index) => ({ ...run, id: 200 - index }))]
            : securityWorkflow
              ? [
                  {
                    ...run,
                    id: 301,
                    workflow_id: 10,
                    check_suite_id: 30_000,
                    pull_requests: [association()],
                    status: "completed",
                    conclusion: "success",
                  },
                  run,
                ]
              : [run, previous];
        for (let index = 1; index < oldRunCount; index += 1) {
          nodes.push(
            ownedCheck(
              1_000 + index,
              `old matrix shard ${index + 1}`,
              oldConclusion,
              10_000 - index,
              100 - index,
              "pull_request",
            ),
          );
          pr.statusCheckRollup.contexts.totalCount += 1;
        }
        if (olderRunOutsidePage) {
          // Multiple visible jobs share one exact old-run metadata read.
          pr.statusCheckRollup.contexts.nodes.push({
            ...pr.statusCheckRollup.contexts.nodes[0]!,
            databaseId: 9_001,
            name: "old matrix shard 2",
          });
          pr.statusCheckRollup.contexts.totalCount += 1;
        }
        if (securityWorkflow) {
          for (const check of nodes) {
            check.checkSuite!.workflowRun!.workflow!.databaseId = 20;
          }
        }
        const result = await replayGh(
          `
const metadataRead = calls.some((call) => call[1] === "repos/openclaw/openclaw/actions/runs/100");
const pr = { ...${JSON.stringify(pr)}, ...(metadataRead ? ${JSON.stringify(afterMetadata ?? {})} : {}) };
if (metadataRead && ${Boolean(afterMetadataState)}) pr.statusCheckRollup.state = ${JSON.stringify(afterMetadataState)};
const runs = ${JSON.stringify(listedRuns)};
const previousRuns = ${JSON.stringify(previousRuns)};
if (args[0] === "browse") {
  console.log("https://github.com/openclaw/openclaw");
  process.exit(0);
}
else if (args.includes("repos/openclaw/openclaw/pulls/42")) {
  if (${slowWatchPr} && calls.some((call) => call.includes("repos/openclaw/openclaw/pulls/42"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
  value = { state: pr.state.toLowerCase(), html_url: "https://github.com/openclaw/openclaw/pull/42", mergeable: pr.mergeable, head: { sha: pr.headRefOid } };
}
else if (args[0] === "run" && args[1] === "view") {
  if (${slowFinalRun} && calls.some((call) => call[0] === "run" && call[1] === "view")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
  value = runs.find((run) => String(run.id) === args[2]);
}
else if (${completion === "ci-run"} && args.some(arg => /[/]actions[/]runs[/][0-9]+$/.test(arg)) && args.includes("--include")) {
  if (${slowFinalRun}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
  const runId = Number(args.find(arg => /[/]actions[/]runs[/][0-9]+$/.test(arg)).split("/").at(-1));
  value = { ...runs.find(run => run.id === runId), run_attempt: 1 };
}
else if (${completion === "ci-run"} && args.some(arg => arg.includes("/attempts/1/jobs?"))) value = { total_count: 0, jobs: [] };
else if (${completion !== "ci-run"} && args[0] === "api" && args[1] === "graphql") {
  if (args.some((arg) => arg.includes("checkRunCountsByState"))) pr.statusCheckRollup.contexts = {};
  value = { data: { repository: { pullRequest: pr } } };
}
else if (args.includes("repos/openclaw/openclaw/actions/workflows/ci.yml/runs")) value = { total_count: ${olderRunOutsidePage ? 21 : 2}, workflow_runs: runs };
else if (args[1]?.startsWith("repos/openclaw/openclaw/actions/runs/")) {
  if (${slowMetadata}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
  value = previousRuns[100 - Number(args[1].split("/").at(-1))] ?? runs.find((run) => run.id === Number(args[1].split("/").at(-1)));
  if (args[1].endsWith("/201") && calls.some((call) => call[1] === args[1])) value = { ...value, ...${JSON.stringify(successorAfterFirstRead ?? {})} };
}
else if (args[1]?.includes("/actions/runs?event=pull_request_target")) value = { workflow_runs: [{ ...runs[0], event: "pull_request_target", pull_requests: [] }] };
else throw new Error("unexpected gh invocation: " + JSON.stringify(args));
`,
          {
            args: completion
              ? ["--completion", completion, "--timeout", "1"]
              : oldRunCount > 1
                ? ["--timeout", "6"]
                : ["--timeout", "1"],
            clock: slowMetadata || slowFinalRun || slowWatchPr ? "wall" : "poll",
          },
        );
        expectRun(result, exitCode, `ATTACHED run=${expectedRun}`);
        expect(result.stdout).toContain(output);
        expect(
          result.calls.filter((call) => call[1] === "repos/openclaw/openclaw/actions/runs/100"),
        ).toHaveLength(
          (securityWorkflow && !hiddenContexts) ||
            (olderRunOutsidePage && expectedMetadataReads > 0)
            ? 1
            : 0,
        );
        const metadataReads = result.calls.filter((call) =>
          call[1]?.startsWith("repos/openclaw/openclaw/actions/runs/"),
        );
        expect(metadataReads).toHaveLength(
          securityWorkflow
            ? hiddenContexts
              ? 0
              : oldRunCount + (oldRunCount > 31 ? 2 : 1)
            : olderRunOutsidePage
              ? expectedMetadataReads
              : 0,
        );
        let readsThisPoll = 0;
        for (const call of result.calls) {
          if (call[0] === "run" && call[1] === "view") {
            readsThisPoll = 0;
          }
          if (call[1]?.startsWith("repos/openclaw/openclaw/actions/runs/")) {
            readsThisPoll += 1;
          }
          expect(readsThisPoll).toBeLessThanOrEqual(32);
        }
      },
    );
  });

  describe.skipIf(process.platform === "win32")("queued placeholder CLI evidence", () => {
    it.each([
      { state: "FAILURE", observed: 1 },
      { state: "PENDING", observed: 1 },
      { state: "FAILURE", observed: 2 },
      { state: "PENDING", observed: 1, rest: true },
    ])(
      "reconciles the captured queued group with aggregate $state and $observed observed checks (REST: $rest)",
      async ({ state, observed, rest }) => {
        const { fixture, rollup } = placeholder();
        rollup.state = state;
        if (observed === 2) {
          // Synthetic visibility of another captured alias proves group reads are shared.
          const queued = queuedCheck(rollup.contexts);
          rollup.contexts.nodes.push({ ...queued, databaseId: 98802098559 });
          rollup.contexts.totalCount += 1;
        }
        const result = await replayPlaceholder(fixture, { watchTimeout: 5, rest });
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(result.stdout).toContain(
          `STATUS rollup=green github_rollup=${state} pending=0 superseded=${observed}`,
        );
        expect(result.stdout).toContain("GREEN");
        // Cost and ordering matter: direct proof precedes run revalidation and
        // a fresh rollup and CI-run check, followed by a final PR lifecycle check.
        const calls = parseCalls(result.calls);
        expect(calls.filter((call) => call[1]?.includes("/attempts/"))).toHaveLength(1);
        const directReads = calls.filter((call) => call[1]?.includes("/actions/jobs/"));
        expect(
          directReads
            .map((call) => Number(call[1]?.split("/").at(-1)))
            .toSorted((left, right) => left - right),
        ).toEqual(fixture.directJobs.map((job) => job.id).toSorted((left, right) => left - right));
        const finalEvidenceRead = calls.findLastIndex(
          (call) => call[1] === "repos/openclaw/openclaw/actions/runs/33155056361",
        );
        expect(finalEvidenceRead).toBeGreaterThan(
          calls.findLastIndex((call) => call[1]?.includes("/actions/jobs/")),
        );
        expect(calls[finalEvidenceRead]).toContain("Cache-Control: max-age=0");
        const finalRollupRead = calls.findLastIndex((call) =>
          rest ? call[1]?.includes("/check-runs?") : call[1] === "graphql",
        );
        expect(finalRollupRead).toBeGreaterThan(finalEvidenceRead);
        expect(calls.findLastIndex((call) => call[0] === "run")).toBeGreaterThan(finalRollupRead);
        if (rest) {
          expect(calls.filter((call) => call[1] === "graphql")).toHaveLength(1);
        }
        expect(calls.at(-1)).toContain("repos/openclaw/openclaw/pulls/42");
        expect(calls.at(-1)).toContain("Cache-Control: max-age=0");
      },
    );

    it.each([
      { aliasCount: 32, exitCode: 0 },
      { aliasCount: 33, exitCode: 16 },
    ])(
      "bounds direct verification of a $aliasCount-alias group",
      async ({ aliasCount, exitCode }) => {
        const fixture = structuredClone(placeholderFixture);
        const alias = fixture.directJobs[0];
        assert(alias);
        for (let index = fixture.directJobs.length; index < aliasCount; index += 1) {
          const extra = { ...alias, id: 1_000_000 + index };
          fixture.jobs.jobs.push(extra);
          fixture.directJobs.push(extra);
        }
        fixture.jobs.total_count = fixture.jobs.jobs.length;
        const result = await replayPlaceholder(fixture, { watchTimeout: exitCode === 0 ? 5 : 1 });
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(exitCode);
        const calls = parseCalls(result.calls);
        const directReads = calls.filter((call) => call[1]?.includes("/actions/jobs/"));
        expect(directReads).toHaveLength(exitCode === 0 ? aliasCount : 0);
        if (exitCode !== 0) {
          expect(result.stdout).toContain("pending=1");
          expect(result.stdout).not.toContain("GREEN");
        }
      },
    );

    it("bounds a slow alias read by the remaining watcher deadline", async () => {
      const result = await replayPlaceholder(structuredClone(placeholderFixture), {
        delayFirstAlias: true,
        clock: "wall",
      });
      expectRun(result, 16, "pending=1", "GREEN");
      const calls = parseCalls(result.calls);
      expect(calls.filter((call) => call[1]?.includes("/actions/jobs/"))).toHaveLength(1);
      expect(result.calls).not.toContain('"slow-alias-completed"');
    });

    it.each<[string, Record<string, unknown>, number, string]>([
      ["moved head", { headRefOid: sha, statusCheckRollup: null }, 11, "HEAD-MOVED"],
      ["closed PR", { state: "CLOSED" }, 10, "PR-CLOSED"],
      ["conflicting PR", { mergeable: false }, 14, "CONFLICTING-MID-WAIT"],
    ])("rechecks a %s after alias verification", async (_label, patch, exitCode, output) => {
      const fixture = structuredClone(placeholderFixture);
      const { afterAliasScan, pr } = refreshedPlaceholder(fixture);
      Object.assign(pr, patch);
      const result = await replayPlaceholder(fixture, { afterAliasScan, watchTimeout: 5 });
      expectRun(result, exitCode, output, "GREEN");
    });

    it.each<[string, Record<string, unknown>, number, boolean?]>([
      ["new pending required check", { status: "QUEUED", conclusion: null }, 16, true],
      ["new failed required check", { status: "COMPLETED", conclusion: "FAILURE" }, 15, true],
      ["starts running", { status: "IN_PROGRESS" }, 16],
      ["fails", { status: "COMPLETED", conclusion: "FAILURE" }, 15],
      ["loses its conclusion", { status: "COMPLETED", conclusion: null }, 16],
      ["is renamed", { name: "different required check" }, 16],
    ])("revalidates alias evidence: %s", async (_label, patch, exitCode, added) => {
      const fixture = structuredClone(placeholderFixture);
      const { afterAliasScan, contexts } = refreshedPlaceholder(fixture);
      if (added) {
        Object.assign(contexts, {
          totalCount: contexts.totalCount + 1,
          nodes: [...contexts.nodes, { kind: "CheckRun", name: "new required check", ...patch }],
        });
      } else {
        Object.assign(queuedCheck(contexts), patch);
      }
      const result = await replayPlaceholder(fixture, { afterAliasScan, watchTimeout: 5 });
      expectBlocked(result, exitCode);
    });

    it.each([
      { status: "IN_PROGRESS", conclusion: null, exitCode: 16, initiallyVisible: false },
      { status: "COMPLETED", conclusion: "FAILURE", exitCode: 15, initiallyVisible: true },
    ])(
      "keeps a changed lower-ID alias blocking ($status, initially visible: $initiallyVisible)",
      async ({ status, conclusion, exitCode, initiallyVisible }) => {
        const { fixture, contexts } = placeholder();
        const queued = queuedCheck(contexts);
        const lower = { ...queued, databaseId: 98802098559 };
        if (initiallyVisible) {
          contexts.nodes.push(lower);
          contexts.totalCount += 1;
        }
        const { afterAliasScan, contexts: refreshed } = refreshedPlaceholder(fixture);
        if (!initiallyVisible) {
          refreshed.nodes.push(lower);
          refreshed.totalCount += 1;
        }
        const changed = refreshed.nodes.find((check) => check.databaseId === lower.databaseId);
        assert(changed);
        Object.assign(changed, { status, conclusion });
        const result = await replayPlaceholder(fixture, { afterAliasScan, watchTimeout: 5 });
        expectBlocked(result, exitCode);
      },
    );

    it.each([33155056361, 33155056360])(
      "still supersedes an older failed check from run %s",
      async (runId) => {
        const { fixture, contexts } = placeholder();
        const queued = queuedCheck(contexts);
        const older = structuredClone(queued);
        Object.assign(older, {
          databaseId: 98790000000,
          status: "COMPLETED",
          conclusion: "FAILURE",
        });
        older.checkSuite.workflowRun.databaseId = runId;
        contexts.nodes.push(older);
        contexts.totalCount += 1;
        const result = await replayPlaceholder(fixture, { watchTimeout: 5 });
        expectRun(result, 0, "GREEN");
      },
    );

    it("rechecks the attached run after refreshing the PR snapshot", async () => {
      const fixture = structuredClone(placeholderFixture);
      const result = await replayPlaceholder(fixture, {
        runViewSnapshots: [fixture.run, fixture.run, { status: "in_progress", conclusion: null }],
        watchTimeout: 5,
      });
      expectRun(result, 16, "STATUS rollup=green github_rollup=FAILURE pending=0", "GREEN");
    });

    it("keeps the captured merged PR closed", async () => {
      const result = await replayPlaceholder(structuredClone(placeholderFixture), { merged: true });
      expectRun(result, 10, "PR-CLOSED state=MERGED");
      expect(result.calls).not.toContain("/actions/");
    });

    it.each([
      ["no same-name replacement", { name: "different job" }],
      ["active replacement", { status: "in_progress", conclusion: null }],
      ["failed replacement", { conclusion: "failure" }],
      ["unexecuted replacement", { runner_id: null, steps: [] }],
      ["another attempt", { run_attempt: 2 }],
      ["another run", { run_id: 33155056362 }],
      ["another head", { head_sha: sha }],
      ["missing attempt", { run_attempt: undefined }],
    ])("keeps pending for %s in the attempt list", async (_label, patch) => {
      const fixture = structuredClone(placeholderFixture);
      Object.assign(
        fixture.jobs.jobs.find((job) => job.id === 98802098754)!,
        patch,
      );
      const result = await replayPlaceholder(fixture);
      expectBlocked(result);
      expect(result.calls).toContain("/attempts/3/jobs?per_page=100&page=1");
    });

    // Independent rejection fixtures keep their own CLI process and clock state.
    // Keep successful scans and short-deadline job scans serial.
    it.concurrent.each([
      ["assigned queued job", { runner_id: 123 }],
      ["executed steps", { steps: [{ status: "completed", conclusion: "success" }] }],
      ["missing steps", { steps: undefined }],
      ["missing runner", { runner_id: undefined }],
      ["different check ID", { id: 98802098787 }],
      ["different name", { name: "different job" }],
      ["different run", { run_id: 33155056362 }],
      ["different head", { head_sha: sha }],
      ["different attempt", { run_attempt: 4 }],
      ["active job", { status: "in_progress" }],
      ["failed job", { conclusion: "failure" }],
    ])("requires direct unexecuted-job proof: %s", async (_label, patch) => {
      const fixture = structuredClone(placeholderFixture);
      const result = await replayPlaceholder(fixture, {
        watchTimeout: 5,
        directJobs: fixture.directJobs.map((job) =>
          job.id === 98802098786 ? Object.assign({}, job, patch) : job,
        ),
      });
      expectBlocked(result);
      expect(result.calls).toContain('"repos/openclaw/openclaw/actions/jobs/98802098786"');
    });

    it.each([
      ["executed", { steps: [{ status: "completed", conclusion: "success" }] }],
      ["active", { status: "in_progress", runner_id: 123 }],
      ["failed", { status: "completed", conclusion: "failure" }],
      ["malformed", { run_attempt: undefined }],
    ])("keeps the group pending when a non-rollup sibling is %s", async (_label, patch) => {
      const fixture = structuredClone(placeholderFixture);
      const result = await replayPlaceholder(fixture, {
        directJobs: fixture.directJobs.map((job) =>
          job.id === 98802098559 ? Object.assign({}, job, patch) : job,
        ),
      });
      expectBlocked(result);
      expect(result.calls).toContain('"repos/openclaw/openclaw/actions/jobs/98802098559"');
    });

    it("rejects a newer rerun attempt after collecting REST alias evidence", async () => {
      const fixture = structuredClone(placeholderFixture);
      const result = await replayPlaceholder(fixture, {
        rest: true,
        runSnapshots: [
          fixture.run,
          { ...fixture.run, run_attempt: 4, status: "in_progress", conclusion: null },
        ],
        watchTimeout: 5,
      });
      expectBlocked(result, 16, "\nGREEN");
      expect(result.calls).toContain('"repos/openclaw/openclaw/actions/jobs/98802098786"');
      expect(
        result.calls.split("\n").filter((call) => call.startsWith('["api","graphql",')),
      ).toHaveLength(1);
    });

    it.concurrent.each([
      ["missing ID", { id: undefined }],
      ["missing head", { head_sha: undefined }],
      ["missing workflow", { workflow_id: undefined }],
      ["missing attempt", { run_attempt: undefined }],
      ["different workflow", { workflow_id: 1 }],
      ["different workflow path", { path: ".github/workflows/other.yml" }],
      ["different head", { head_sha: sha }],
      ["different run", { id: 33155056362 }],
      ["active newer attempt", { run_attempt: 4, status: "in_progress", conclusion: null }],
      ["failed newer attempt", { run_attempt: 4, conclusion: "failure" }],
      ["successful newer attempt", { run_attempt: 4 }],
    ])("rejects changed run evidence after collecting jobs: %s", async (_label, patch) => {
      const fixture = structuredClone(placeholderFixture);
      const result = await replayPlaceholder(fixture, {
        watchTimeout: 5,
        runSnapshots: [fixture.run, { ...fixture.run, ...patch }],
      });
      expectBlocked(result);
      const runReads = result.calls
        .split("\n")
        .filter((call) => call.includes('"repos/openclaw/openclaw/actions/runs/33155056361"'));
      expect(runReads.length).toBeGreaterThanOrEqual(2);
    });

    it.concurrent("does not ignore an extra successful same-name sibling", async () => {
      const fixture = structuredClone(placeholderFixture);
      const replacement = fixture.jobs.jobs.find((job) => job.id === 98802098754);
      assert(replacement);
      const result = await replayPlaceholder(fixture, {
        jobPages: [
          restPage(
            "jobs",
            [...fixture.jobs.jobs, { ...replacement, id: 98802098799 }],
            fixture.jobs.total_count + 1,
          ),
        ],
      });
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(16);
      expect(result.calls).toContain("/attempts/3/jobs?per_page=100&page=1");
    });

    it.concurrent.each([
      [
        "unrelated workflow",
        { checkSuite: { workflowRun: { databaseId: 33155056361, workflow: { databaseId: 1 } } } },
      ],
      [
        "unrelated run",
        {
          checkSuite: {
            workflowRun: { databaseId: 33155056362, workflow: { databaseId: 209874334 } },
          },
        },
      ],
      ["missing check ID", { databaseId: undefined }],
      ["App check without lineage", { checkSuite: undefined }],
      ["in-progress check", { status: "IN_PROGRESS" }],
      [
        "required status context",
        { kind: "StatusContext", context: "required status", state: "PENDING" },
      ],
    ])("does not reconcile %s", async (_label, patch) => {
      const { fixture, contexts } = placeholder();
      Object.assign(queuedCheck(contexts), patch);
      const result = await replayPlaceholder(fixture);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(16);
      expect(result.calls).not.toContain("/attempts/");
      expect(result.calls).toContain('["api","graphql",');
    });

    it.concurrent.each([
      [
        "pending required App check",
        { kind: "CheckRun", name: "required App", status: "QUEUED" },
        16,
      ],
      [
        "failed required App check",
        { kind: "CheckRun", name: "required App", status: "COMPLETED", conclusion: "FAILURE" },
        15,
      ],
      [
        "pending required status context",
        { kind: "StatusContext", context: "required status", state: "EXPECTED" },
        16,
      ],
      [
        "failed required status context",
        { kind: "StatusContext", context: "required status", state: "FAILURE" },
        15,
      ],
      [
        "unknown completed conclusion",
        { kind: "CheckRun", name: "required App", status: "COMPLETED" },
        16,
      ],
    ] as const)("keeps %s independently blocking", async (_label, sibling, exitCode) => {
      const { fixture, contexts } = placeholder();
      // Synthetic counterexamples add a separate, lineage-less required context.
      Object.assign(contexts, {
        totalCount: contexts.totalCount + 1,
        nodes: [...contexts.nodes, sibling],
      });
      const result = await replayPlaceholder(fixture, { watchTimeout: 5 });
      expectBlocked(result, exitCode);
      expect(result.stdout).toContain(
        `STATUS rollup=${exitCode === 16 ? "pending" : "failing"} github_rollup=FAILURE`,
      );
      if (exitCode === 16) {
        expect(result.stdout).toContain("superseded=1");
        expect(result.stdout).toContain("TIMEOUT github_rollup=FAILURE");
      }
    });

    it.concurrent.each(["unknown", "truncated", "unfinished pagination", "missing count"])(
      "does not green an %s rollup",
      async (scenario) => {
        const { fixture, rollup } = placeholder();
        if (scenario === "unknown") {
          rollup.state = "UNKNOWN";
        } else if (scenario === "truncated") {
          rollup.contexts.totalCount += 1;
        } else if (scenario === "missing count") {
          Object.assign(rollup.contexts, { totalCount: undefined });
        } else {
          rollup.contexts.pageInfo.hasNextPage = true;
        }
        const result = await replayPlaceholder(fixture);
        expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
        expect(result.stdout).not.toContain("GREEN");
        expect(result.calls).not.toContain("/attempts/");
        expect(result.calls).toContain('["api","graphql",');
      },
    );

    it.each(["in_progress", "completed"])(
      "avoids evidence scans on routine %s polls",
      async (status) => {
        const fixture = structuredClone(placeholderFixture);
        fixture.run.status = status;
        if (status === "completed") {
          const rollup = fixture.graphql.data.repository.pullRequest.statusCheckRollup;
          rollup.state = "SUCCESS";
          rollup.contexts.nodes = rollup.contexts.nodes.slice(0, 1);
          rollup.contexts.totalCount = 1;
        }
        const result = await replayPlaceholder(fixture);
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(
          status === "completed" ? 0 : 16,
        );
        expect(result.calls).not.toContain("/attempts/");
        expect(result.calls).not.toContain("/actions/jobs/");
      },
    );

    it.each(["complete", "missing page", "changed count", "duplicate IDs", "over limit"])(
      "requires complete bounded attempt pagination: %s",
      async (scenario) => {
        const fixture = structuredClone(placeholderFixture);
        // Synthetic pagination padding from the captured successful sibling; IDs/names
        // are deliberately unique so the target group only appears on the second page.
        const padding = Array.from({ length: 100 }, (_, index) => ({
          ...fixture.jobs.jobs.find((job) => job.id === 98802098742)!,
          id: scenario === "duplicate IDs" ? 1_000 : 1_000 + index,
          name: `pagination sibling ${index}`,
        }));
        const firstPage = restPage("jobs", padding, 100 + fixture.jobs.total_count);
        const lastPage = restPage("jobs", fixture.jobs.jobs, firstPage.total_count);
        const jobPages = [firstPage, lastPage];
        if (scenario === "missing page") {
          jobPages.pop();
        }
        if (scenario === "changed count") {
          lastPage.total_count += 1;
        }
        if (scenario === "over limit") {
          firstPage.total_count = 1_001;
        }
        const result = await replayPlaceholder(fixture, {
          jobPages,
          watchTimeout: scenario === "complete" ? 5 : 1,
        });
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(
          scenario === "complete" ? 0 : 16,
        );
        if (scenario === "complete") {
          expect(result.calls).toContain("per_page=100&page=2");
        }
      },
    );
  });

  it.each([
    { label: "transition at deadline", outcome: "transitioned", once: false },
    { label: "unresolved at deadline", outcome: undefined, once: false },
    { label: "unresolved single pass", outcome: undefined, once: true },
  ])("polls until $label", async ({ outcome, once }) => {
    let now = 0;
    const waits: number[] = [];
    let polls = 0;
    const result = await pollUntilDeadline({
      deadline: 1_000,
      interval: 120,
      once,
      now: () => now,
      wait: async (milliseconds) => {
        waits.push(milliseconds);
        now += milliseconds;
      },
      poll: () => (++polls === 2 ? outcome : undefined),
    });
    expect(result).toBe(outcome);
    expect(waits).toEqual(once ? [] : [1_000]);
    expect(now).toBe(once ? 0 : 1_000);
    expect(polls).toBe(once ? 1 : 2);
  });

  it("warns for an already-completed late attachment without changing attachment", () => {
    expect(classifyRunAttachment(102, { status: "completed", conclusion: "success" })).toEqual({
      attach: true,
      warning:
        "WARN attaching to already-completed run 102 (started before watcher); pass --after 102 to require a fresh run",
    });
    expect(classifyRunAttachment(102, { status: "completed", conclusion: "success" }, 101)).toEqual(
      { attach: true, warning: undefined },
    );
    expect(classifyRunAttachment(102, { status: "completed", conclusion: "skipped" })).toEqual({
      attach: false,
    });
  });

  function rollupCheck(
    name: string,
    conclusion: string | null,
    run?: number,
    workflow?: number,
    databaseId?: number,
  ): RollupCheck {
    return {
      kind: "CheckRun",
      name,
      status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
      conclusion,
      ...(databaseId === undefined ? {} : { databaseId }),
      ...(run === undefined
        ? {}
        : { checkSuite: { workflowRun: { databaseId: run, workflow: { databaseId: workflow } } } }),
    };
  }

  function expectedRollup(
    verdict: ReturnType<typeof classifyRollup>["verdict"],
    failingNames: string[] = [],
    pendingCount = 0,
    supersededCount = 0,
  ) {
    return { verdict, pendingCount, failingNames, supersededCount };
  }

  it.each<
    [
      label: string,
      nodes: RollupCheck[],
      expected: ReturnType<typeof classifyRollup>,
      state?: string,
      totalCount?: number,
    ]
  >([
    [
      "optional cancellation cannot supersede a required failure",
      [
        { ...rollupCheck("unit", "FAILURE", 100, 10, 1_000), isRequired: true },
        { ...rollupCheck("unit", "CANCELLED", 200, 10, 2_000), isRequired: false },
      ],
      expectedRollup("FAILING", ["unit"]),
    ],
    [
      "optional cancellation cannot hide uncollected contexts",
      [{ ...rollupCheck("review", "CANCELLED"), isRequired: false }],
      expectedRollup("FAILING", ["status rollup", "+1 more contexts not shown"]),
      "FAILURE",
      2,
    ],
    [
      "sanitized failing check and status-context names",
      [
        rollupCheck(
          "unit Crème 日本語 １２３ / (1)\u001b[31mowned\u001b[0m\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007\u202Eright 😀",
          "FAILURE",
        ),
        { kind: "StatusContext", context: "deploy\n\r\t\u0000prod", state: "ERROR" },
      ],
      expectedRollup("FAILING", [
        "deploy?prod",
        "unit Crème 日本語 １２３ / (1)?owned?link?right ?",
      ]),
    ],
    [
      "truncated failing rollup",
      [rollupCheck("unit", "CANCELLED"), rollupCheck("unit", "SUCCESS")],
      expectedRollup("FAILING", ["unit", "+2 more contexts not shown"]),
      "FAILURE",
      4,
    ],
    [
      "cancelled and timed-out attempts",
      [
        rollupCheck("Auto response", "FAILURE"),
        rollupCheck("unit", "CANCELLED"),
        rollupCheck("unit", "SUCCESS"),
        rollupCheck("lint", "TIMED_OUT"),
      ],
      expectedRollup("FAILING", ["lint", "unit"]),
      "ERROR",
    ],
    [
      "pending same-run check replacement",
      [
        rollupCheck("unit", "CANCELLED", 500, 20, 1_000),
        rollupCheck("unit", null, 500, 20, 2_000),
        rollupCheck("CI", null, 150, 10),
      ],
      expectedRollup("PENDING", [], 2, 1),
    ],
    [
      "interleaved distinct workflows",
      [
        rollupCheck("old deploy", "CANCELLED", 200, 20),
        rollupCheck("unit", "FAILURE", 300, 10),
        rollupCheck("deploy", "SUCCESS", 400, 20),
      ],
      expectedRollup("FAILING", ["old deploy", "unit"]),
    ],
    [
      "unseen contexts after supersession",
      [
        rollupCheck("CI", "CANCELLED", 100, 20, 1_000),
        rollupCheck("CI", "SUCCESS", 200, 20, 2_000),
      ],
      expectedRollup("FAILING", ["status rollup", "+1 more contexts not shown"], 0, 1),
      "FAILURE",
      3,
    ],
  ])("classifies %s", (_label, nodes, expected, state, totalCount) => {
    expect(
      classifyRollup({
        state: state ?? "FAILURE",
        contexts: { nodes, ...(totalCount === undefined ? {} : { totalCount }) },
      }),
    ).toEqual(expected);
  });

  it.each([2, 11])("collects a %s-context rollup within ten pages", (totalCount) => {
    const cursors: Array<string | null> = [];
    const result = collectRollupContexts((cursor) => {
      cursors.push(cursor);
      const calls = cursors.length;
      const complete = totalCount === 2;
      return {
        statusCheckRollup: {
          state: complete ? "PENDING" : "FAILURE",
          contexts: {
            totalCount,
            nodes: [
              {
                kind: "CheckRun",
                name: complete ? (cursor === null ? "first" : "second") : `page-${calls}`,
              },
            ],
            pageInfo: {
              hasNextPage: !complete || cursor === null,
              endCursor: complete ? (cursor === null ? "next" : null) : `cursor-${calls}`,
            },
          },
        },
      };
    });
    if (totalCount === 2) {
      expect(cursors).toEqual([null, "next"]);
      expect(result?.statusCheckRollup?.contexts?.totalCount).toBe(2);
      expect(result?.statusCheckRollup?.contexts?.nodes?.map((node) => node.name)).toEqual([
        "first",
        "second",
      ]);
    } else {
      expect(cursors).toHaveLength(10);
      expect(result?.statusCheckRollup?.contexts?.nodes).toHaveLength(10);
    }
  });

  it.each(["changed count", "missing page"])("rejects pagination with a %s", (scenario) => {
    expect(() =>
      collectRollupContexts((cursor) => {
        if (cursor !== null && scenario === "missing page") {
          return { headRefOid: "b".repeat(40), statusCheckRollup: null };
        }
        return {
          headRefOid: sha,
          statusCheckRollup: {
            state: scenario === "missing page" ? "SUCCESS" : "PENDING",
            contexts: {
              totalCount: cursor === null ? 2 : 3,
              nodes: [{ kind: "CheckRun", name: cursor === null ? "first" : "second" }],
              pageInfo:
                cursor === null
                  ? { hasNextPage: true, endCursor: "next" }
                  : { hasNextPage: false, endCursor: null },
            },
          },
        };
      }),
    ).toThrow("rollup snapshot changed during pagination");
  });
});
