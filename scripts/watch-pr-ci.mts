#!/usr/bin/env node
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs as parseNodeArgs } from "node:util";
import { z } from "zod";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { execGhJson, workflowRunsApiArgs } from "./lib/plain-gh.mjs";
import {
  createPrRollupReader,
  FAILURE_CONCLUSIONS,
  isOptionalCancelledCheck,
  RollupPageSchema,
  type RollupCheck,
  type RollupPayload,
  type RollupPage,
} from "./lib/watch-pr-ci-rollup.mts";
import { createCiRunReader } from "./lib/watch-pr-ci-run.mts";
import { createPrMetadataReader } from "./pr-lib/github.mjs";

const USAGE =
  "Usage: node scripts/watch-pr-ci.mjs <pr-number> <head-sha> [--repo owner/repo] [--after run-id] [--attach-timeout 900] [--timeout 3600] [--interval 120] [--completion rollup|ci-run] [--once] [--merge-admission]";

const optional = <T,>(schema: z.ZodType<T>) => schema.optional().catch(undefined);
const optionalNullable = <T,>(schema: z.ZodType<T>) => optional(schema.nullable());
const validArray = <T,>(schema: z.ZodType<T>) =>
  z.array(z.unknown()).transform((values) =>
    values.flatMap((value) => {
      const parsed = schema.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    }),
  );
const optionalString = optional(z.string());
const optionalNumber = optional(z.number());
const RunListItemSchema = z.object({
  id: z.number(),
  workflow_id: optionalNumber,
  check_suite_id: optionalNumber,
  event: optionalString,
  head_sha: optionalString,
  pull_requests: optional(
    z.array(z.object({ number: z.number().int().positive(), head: z.object({ sha: z.string() }) })),
  ),
  conclusion: optionalNullable(z.string()),
  status: optionalString,
});
const RunListSchema = z
  .object({ workflow_runs: validArray(RunListItemSchema) })
  .transform((response) => response.workflow_runs)
  .catch([]);
const RunStatusSchema = z
  .object({
    status: optionalString,
    conclusion: optionalNullable(z.string()),
    jobs: optional(
      z
        .array(
          z.object({
            name: z.string().min(1),
            status: z.string().min(1),
            conclusion: z.string().nullable(),
          }),
        )
        .max(1_000),
    ),
  })
  .catch({});
const evidenceId = z.number().int().positive();
const CompletedRunSchema = z.object({
  id: evidenceId,
  workflow_id: evidenceId,
  head_sha: z.string(),
  run_attempt: evidenceId,
  path: z.literal(".github/workflows/ci.yml"),
  status: z.literal("completed"),
  conclusion: z.literal("success"),
});
const AttemptJobSchema = z.object({
  id: evidenceId,
  run_id: evidenceId,
  run_attempt: evidenceId,
  head_sha: z.string(),
  name: z.string().min(1),
  status: z.string(),
  conclusion: z.string().nullable(),
  runner_id: evidenceId.nullable(),
  steps: z.array(z.object({ status: z.string(), conclusion: z.string().nullable() })),
});
const AttemptJobsPageSchema = z.object({
  total_count: z.number().int().nonnegative().max(1_000),
  jobs: z.array(AttemptJobSchema).max(100),
});

type RunListItem = z.infer<typeof RunListItemSchema>;
type RunStatus = z.infer<typeof RunStatusSchema>;
type JobIdentity = { runId: number; checkId: number };
type PrRunReplacement = ReadonlyMap<number, { workflowId: number; checkSuiteId: number }>;
const MAX_EVIDENCE_READS_PER_POLL = 32;
const GH_READ_OPTIONS = {
  stdio: ["ignore", "pipe", "pipe"],
  timeout: 60_000,
} satisfies Parameters<typeof execGhJson>[1];
const ANSI_ESCAPE_SEQUENCE = new RegExp(
  "[\\u001B\\u009B][[\\]()#;?]*" +
    "(?:(?:(?:(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]+)*" +
    "|[a-zA-Z\\d]+(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]*)*)?" +
    "(?:\\u0007|\\u001B\\u005C|\\u009C))" +
    "|(?:(?:\\d{1,4}(?:;\\d{0,4})*)?" +
    "[\\dA-PR-TZcf-nq-uy=><~]))",
  "g",
);
const UNSAFE_CHECK_NAME_RUN = /[^\u0020-\u007E\p{L}\p{M}\p{N}]+/gu;

function positiveInteger(value: string, name: string) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

export function parseArgs(argv: string[]) {
  let parsed;
  try {
    parsed = parseNodeArgs({
      args: argv,
      allowPositionals: true,
      options: {
        repo: { type: "string", default: "openclaw/openclaw" },
        after: { type: "string" },
        "attach-timeout": { type: "string", default: "900" },
        timeout: { type: "string" },
        interval: { type: "string", default: "120" },
        completion: { type: "string", default: "rollup" },
        once: { type: "boolean", default: false },
        "merge-admission": { type: "boolean" },
      },
    });
  } catch {
    throw new Error(USAGE);
  }
  const [prValue, rawSha, ...extra] = parsed.positionals;
  if (!prValue || !rawSha || extra.length > 0) {
    throw new Error(USAGE);
  }
  const completion = parsed.values.completion;
  if (completion !== "rollup" && completion !== "ci-run") {
    throw new Error("--completion must be rollup or ci-run");
  }
  const args = {
    pr: positiveInteger(prValue, "pr-number"),
    headSha: rawSha.toLowerCase(),
    repo: parsed.values.repo,
    ...(parsed.values.after === undefined
      ? {}
      : { after: positiveInteger(parsed.values.after, "--after") }),
    attachTimeout: positiveInteger(parsed.values["attach-timeout"], "--attach-timeout"),
    timeout:
      parsed.values.timeout === undefined
        ? undefined
        : positiveInteger(parsed.values.timeout, "--timeout"),
    interval: positiveInteger(parsed.values.interval, "--interval"),
    completion,
    once: parsed.values.once,
    ...(parsed.values["merge-admission"] && parsed.values.once && completion === "rollup"
      ? { admission: true }
      : {}),
  };
  if (!/^[0-9a-f]{40}$/u.test(args.headSha)) {
    throw new Error("head-sha must be a full 40-character commit SHA");
  }
  if (!/^[^/\s]+\/[^/\s]+$/u.test(args.repo)) {
    throw new Error("--repo must be owner/repo");
  }
  return args;
}

const checkName = (check: RollupCheck) =>
  check.kind === "StatusContext" ? check.context : check.name;
const sanitizeCheckName = (name: string) =>
  name.replaceAll(ANSI_ESCAPE_SEQUENCE, "\u0000").replaceAll(UNSAFE_CHECK_NAME_RUN, "?");
const isAutoResponse = (check: RollupCheck) =>
  checkName(check)
    ?.toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, " ")
    .trim() === "auto response";

function checkRunIdentity(check: RollupCheck) {
  if (check.kind !== "CheckRun") {
    return undefined;
  }
  const runId = check.checkSuite?.workflowRun?.databaseId;
  const workflowId = check.checkSuite?.workflowRun?.workflow?.databaseId;
  if (typeof runId !== "number" || typeof workflowId !== "number") {
    return undefined;
  }
  return { runId, workflowId, event: check.checkSuite?.workflowRun?.event };
}
const newerJob = (a: JobIdentity, b: JobIdentity) =>
  a.runId !== b.runId ? a.runId > b.runId : a.checkId > b.checkId;

export function classifyRollup(
  rollup: RollupPayload | null | undefined,
  reconciledChecks: ReadonlyMap<number, string> = new Map(),
  replacement?: PrRunReplacement,
  pendingEvidence: ReadonlySet<RollupCheck> = new Set(),
  reportUnavailable?: (check: RollupCheck) => boolean,
) {
  const rawNodes = rollup?.contexts?.nodes ?? [];
  const hiddenContextCount = Math.max(
    0,
    (rollup?.contexts?.totalCount ?? rawNodes.length) - rawNodes.length,
  );
  const relevantNodes = rawNodes.filter((check) => !isOptionalCancelledCheck(check));
  const isReconciledPlaceholder = (check: RollupCheck) =>
    check.databaseId !== undefined &&
    check.name !== undefined &&
    check.name.length > 0 &&
    check.status === "QUEUED" &&
    check.conclusion === null &&
    reconciledChecks.get(check.databaseId) === check.name;
  const bestByJob = new Map<string, JobIdentity & { reconciled: boolean }>();
  for (const check of relevantNodes) {
    const identity = checkRunIdentity(check);
    if (!identity) {
      continue;
    }
    if (check.name && typeof check.databaseId === "number") {
      const key = `${identity.workflowId}:${identity.event ?? ""}:${check.name}`;
      const reconciled = isReconciledPlaceholder(check);
      const candidate = { runId: identity.runId, checkId: check.databaseId, reconciled };
      const best = bestByJob.get(key);
      if (!best || newerJob(candidate, best)) {
        bestByJob.set(key, candidate);
      }
    }
  }
  let supersededCount = 0;
  let reconciledCount = 0;
  const nodes = relevantNodes.filter((check) => {
    const identity = checkRunIdentity(check);
    if (!identity) {
      return true;
    }
    const replaced = replacement?.get(identity.runId);
    if (
      replaced !== undefined &&
      identity.workflowId === replaced.workflowId &&
      check.checkSuite?.databaseId === replaced.checkSuiteId &&
      check.checkSuite?.workflowRun?.event === "pull_request"
    ) {
      supersededCount += 1;
      return false;
    }
    if (isReconciledPlaceholder(check)) {
      reconciledCount += 1;
      supersededCount += 1;
      return false;
    }
    if (check.name && typeof check.databaseId === "number") {
      const best = bestByJob.get(`${identity.workflowId}:${identity.event ?? ""}:${check.name}`);
      const changedAlias = reconciledChecks.has(check.databaseId);
      if (
        best &&
        !(best.reconciled && best.runId === identity.runId && changedAlias) &&
        newerJob(best, { runId: identity.runId, checkId: check.databaseId })
      ) {
        supersededCount += 1;
        return false;
      }
    }
    return true;
  });
  const checks = nodes.filter((check) => !isAutoResponse(check));
  const pendingCount = checks.filter(
    (check) =>
      pendingEvidence.has(check) ||
      (check.kind === "StatusContext"
        ? check.state === "PENDING" || check.state === "EXPECTED"
        : check.status !== "COMPLETED"),
  ).length;
  const failingChecks = checks.filter((check) => {
    if (pendingEvidence.has(check)) {
      return false;
    }
    if (check.kind === "StatusContext") {
      return check.state === "ERROR" || check.state === "FAILURE";
    }
    return typeof check.conclusion === "string" && FAILURE_CONCLUSIONS.has(check.conclusion);
  });
  const failingNames = failingChecks
    .map(checkName)
    .filter((name): name is string => typeof name === "string" && name.length > 0)
    .map(sanitizeCheckName)
    .toSorted()
    .filter((name, index, names) => name !== names[index - 1]);
  if (rollup?.state === "SUCCESS") {
    return { verdict: "GREEN", pendingCount, failingNames: [], supersededCount };
  }
  if (
    rollup?.state === "ERROR" ||
    rollup?.state === "FAILURE" ||
    (rollup?.state === "PENDING" && reconciledCount > 0)
  ) {
    const onlyFailure = failingChecks.length === 1 ? failingChecks[0] : undefined;
    if (
      onlyFailure &&
      rollup.state === "FAILURE" &&
      hiddenContextCount === 0 &&
      pendingCount === 0 &&
      reportUnavailable?.(onlyFailure)
    ) {
      console.log(
        `REPORT UNAVAILABLE: ${failingNames[0]} (check ${onlyFailure.databaseId} failed)`,
      );
    } else if (failingChecks.length > 0) {
      return {
        verdict: "FAILING",
        pendingCount,
        failingNames: [
          ...(failingNames.length > 0 ? failingNames : ["status rollup"]),
          ...(hiddenContextCount > 0 ? [`+${hiddenContextCount} more contexts not shown`] : []),
        ],
        supersededCount,
      };
    }
    if (hiddenContextCount > 0) {
      return {
        verdict: "FAILING",
        pendingCount,
        failingNames: ["status rollup", `+${hiddenContextCount} more contexts not shown`],
        supersededCount,
      };
    }
    const hasUnresolvedChecks = checks.some(
      (check) =>
        check !== onlyFailure &&
        (pendingEvidence.has(check) ||
          (check.kind === "StatusContext"
            ? check.state !== "SUCCESS"
            : check.status !== "COMPLETED" ||
              !["SUCCESS", "SKIPPED", "NEUTRAL"].includes(check.conclusion ?? ""))),
    );
    if (hasUnresolvedChecks) {
      return { verdict: "PENDING", pendingCount, failingNames: [], supersededCount };
    }
    return { verdict: "GREEN", pendingCount, failingNames: [], supersededCount };
  }
  return { verdict: "PENDING", pendingCount, failingNames: [], supersededCount };
}

function ghReadOptions(deadline?: number) {
  if (deadline === undefined) {
    return GH_READ_OPTIONS;
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new Error("watcher evidence deadline elapsed");
  }
  return { ...GH_READ_OPTIONS, timeout: Math.min(GH_READ_OPTIONS.timeout, remaining) };
}

function readPr(
  pr: number,
  readMetadata: ReturnType<typeof createPrMetadataReader>,
  deadline?: number,
) {
  const readDeadline = Date.now() + ghReadOptions(deadline).timeout;
  const metadata = readMetadata(pr, ["state", "mergeable", "headRefOid", "url"], () =>
    ghReadOptions(readDeadline),
  );
  return { ...RollupPageSchema.parse(metadata), url: metadata.url };
}
const buildFindRunArgs = (repo: string, sha: string) =>
  workflowRunsApiArgs(repo, sha, "pull_request", 20);
export const selectRunAfter = (runs: RunListItem[], after?: number) =>
  runs.find((run) => run.conclusion !== "skipped" && (after === undefined || run.id > after));
function findRun(repo: string, sha: string, after?: number, pr?: number) {
  const runs = RunListSchema.parse(execGhJson(buildFindRunArgs(repo, sha), GH_READ_OPTIONS));
  const candidates =
    pr === undefined
      ? runs
      : runs.filter(
          (run) =>
            !run.pull_requests?.length ||
            run.pull_requests.some((request) => request.number === pr),
        );
  const run = selectRunAfter(candidates, after);
  if (!run) {
    return undefined;
  }
  return { run, runs: new Map(runs.map((item) => [item.id, item])) };
}
const readRun = (repo: string, runId: number, deadline?: number) =>
  RunStatusSchema.parse(
    execGhJson(`run view ${runId} --repo ${repo} --json status,conclusion`.split(" "), {
      ...ghReadOptions(deadline),
      env: { ...process.env, OCTOPOOL_FRESH: "1" },
    }),
  );

function formatRunJobs(run: RunStatus) {
  if (!run.jobs) {
    return "jobs=unknown";
  }
  const running = run.jobs.filter((job) => job.status === "in_progress").length;
  const queued = run.jobs.filter((job) => job.status === "queued").length;
  const completed = run.jobs.filter((job) => job.status === "completed").length;
  const failing = run.jobs.filter((job) =>
    FAILURE_CONCLUSIONS.has(job.conclusion?.toUpperCase() ?? ""),
  );
  const names = failing.slice(0, 10).map((job) => sanitizeCheckName(job.name).slice(0, 160));
  return `jobs=${run.jobs.length} running=${running} queued=${queued} completed=${completed} other=${run.jobs.length - running - queued - completed} failing=${failing.length} failed=${JSON.stringify(names)}`;
}

function readQueuedPlaceholderEvidence(
  repo: string,
  headSha: string,
  attached: RunListItem,
  rollup: RollupPayload,
  deadline: number,
) {
  const reconciled = new Map<number, string>();
  const contexts = rollup.contexts;
  const nodes = contexts?.nodes ?? [];
  if (
    !["FAILURE", "ERROR", "PENDING"].includes(rollup.state ?? "") ||
    contexts?.totalCount !== nodes.length ||
    contexts.pageInfo?.hasNextPage !== false
  ) {
    return reconciled;
  }
  const queued = nodes.flatMap((check) => {
    const identity = checkRunIdentity(check);
    return check.status === "QUEUED" &&
      check.conclusion === null &&
      check.name &&
      check.databaseId !== undefined &&
      identity?.runId === attached.id &&
      identity.workflowId === attached.workflow_id
      ? [{ name: check.name, id: check.databaseId }]
      : [];
  });
  if (queued.length === 0) {
    return reconciled;
  }
  const runPath = `repos/${repo}/actions/runs/${attached.id}`;
  const readEvidence = (endpoint: string) =>
    execGhJson(["api", endpoint, "-H", "Cache-Control: max-age=0"], ghReadOptions(deadline));
  const readCompletedRun = () => CompletedRunSchema.parse(readEvidence(runPath));
  const run = readCompletedRun();
  if (
    run.id !== attached.id ||
    run.head_sha !== headSha ||
    run.workflow_id !== attached.workflow_id
  ) {
    return reconciled;
  }
  const jobs: z.infer<typeof AttemptJobSchema>[] = [];
  let totalCount: number | undefined;
  for (let page = 1; page <= 10; page += 1) {
    const response = AttemptJobsPageSchema.parse(
      readEvidence(`${runPath}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`),
    );
    totalCount ??= response.total_count;
    if (response.total_count !== totalCount || response.jobs.length === 0) {
      return reconciled;
    }
    jobs.push(...response.jobs);
    if (jobs.length >= totalCount) {
      break;
    }
  }
  if (jobs.length !== totalCount || new Set(jobs.map((job) => job.id)).size !== jobs.length) {
    return reconciled;
  }
  const sameAttempt = (job: z.infer<typeof AttemptJobSchema>) =>
    job.run_id === run.id && job.run_attempt === run.run_attempt && job.head_sha === headSha;
  const unassignedQueued = (job: z.infer<typeof AttemptJobSchema>) =>
    job.status === "queued" && job.conclusion === null && job.runner_id === null;
  let remainingAliasReads = MAX_EVIDENCE_READS_PER_POLL;
  for (const name of new Set(queued.map((check) => check.name))) {
    const checks = queued.filter((check) => check.name === name);
    const siblings = jobs.filter((job) => job.name === name);
    const aliases = siblings.filter(unassignedQueued);
    const executed = siblings.filter((job) => !unassignedQueued(job));
    const replacement = executed[0];
    if (
      executed.length !== 1 ||
      !replacement ||
      !siblings.every(sameAttempt) ||
      !checks.every((check) => aliases.some((job) => job.id === check.id)) ||
      replacement.status !== "completed" ||
      replacement.conclusion !== "success" ||
      replacement.runner_id === null ||
      replacement.steps.length === 0 ||
      replacement.steps.some(
        (step) =>
          step.status !== "completed" ||
          !["success", "skipped", "neutral"].includes(step.conclusion ?? ""),
      )
    ) {
      continue;
    }
    if (aliases.length > remainingAliasReads) {
      console.log("WARN queued-alias evidence exceeds the per-poll request budget");
      continue;
    }
    const unexecuted = aliases.every((alias) => {
      remainingAliasReads -= 1;
      const direct = AttemptJobSchema.parse(readEvidence(`repos/${repo}/actions/jobs/${alias.id}`));
      return (
        direct.id === alias.id &&
        direct.name === name &&
        sameAttempt(direct) &&
        unassignedQueued(direct) &&
        direct.steps.length === 0
      );
    });
    if (unexecuted) {
      for (const alias of aliases) {
        reconciled.set(alias.id, name);
      }
    }
  }
  const current = readCompletedRun();
  if (JSON.stringify(current) !== JSON.stringify(run)) {
    return new Map<number, string>();
  }
  return reconciled;
}

export function classifyRunAttachment(runId: number, run: RunStatus, after?: number) {
  if (run.conclusion === "skipped") {
    return { attach: false };
  }
  return {
    attach: true,
    warning:
      after === undefined && run.status?.toLowerCase() === "completed"
        ? `WARN attaching to already-completed run ${runId} (started before watcher); pass --after ${runId} to require a fresh run`
        : undefined,
  };
}

function classifyAttachedCiRun(run: RunStatus) {
  if (run.status !== "completed") {
    return { verdict: "PENDING" };
  }
  return run.conclusion === "success"
    ? { verdict: "GREEN" }
    : { verdict: "FAILING", conclusion: run.conclusion ?? "unknown" };
}

function githubPendingCount(rollup: RollupPayload | null | undefined) {
  const { checkRunCountsByState, statusContextCountsByState } = rollup?.contexts ?? {};
  if (!checkRunCountsByState || !statusContextCountsByState) {
    return "unknown";
  }
  return [...checkRunCountsByState, ...statusContextCountsByState]
    .filter(({ state }) =>
      ["PENDING", "EXPECTED", "QUEUED", "WAITING", "REQUESTED", "IN_PROGRESS"].includes(state),
    )
    .reduce((total, { count }) => total + count, 0);
}

function unavailableReport(
  check: RollupCheck,
  pr: RollupPage,
  ciRun: number,
  read: (path: string) => unknown,
) {
  const nodes = pr.statusCheckRollup?.contexts?.nodes ?? [];
  const threads = pr.reviewThreads;
  if (
    pr.mergeable !== "MERGEABLE" ||
    (pr.reviewDecision !== null && pr.reviewDecision !== "APPROVED") ||
    !threads ||
    threads.pageInfo.hasNextPage ||
    !threads.nodes.every((thread) => thread.isResolved)
  ) {
    return false;
  }
  const green = (name: string) =>
    nodes.some(
      (c) =>
        c.kind === "CheckRun" &&
        c.name === name &&
        c.status === "COMPLETED" &&
        c.conclusion === "SUCCESS" &&
        c.checkSuite?.workflowRun?.databaseId === ciRun &&
        (name !== "openclaw/ci-gate" || c.isRequired === true),
    );
  if (
    !green("openclaw/ci-gate") ||
    !green("security-fast") ||
    !["openclaw/ci-gate", "openclaw/security-sensitive-review", "openclaw/dependency-review"].every(
      (context) =>
        nodes.some(
          (c) => c.kind === "StatusContext" && c.context === context && c.state === "SUCCESS",
        ),
    )
  ) {
    return false;
  }
  const suite = check?.checkSuite;
  const run = suite?.workflowRun;
  if (
    check.conclusion !== "FAILURE" ||
    !check.name ||
    check.kind !== "CheckRun" ||
    !check.databaseId ||
    check.status !== "COMPLETED" ||
    !suite?.databaseId ||
    suite.status !== "COMPLETED" ||
    suite.conclusion !== "CANCELLED" ||
    !run?.databaseId ||
    !run.workflow?.databaseId ||
    run.databaseId === ciRun ||
    run.event !== "pull_request" ||
    run.runAttempt !== 1 ||
    !run.displayTitle?.match(/ \[(?:report|advisory)\]$/u) ||
    !run.file?.path.match(/^\.github\/workflows\/[\w.-]+\.ya?ml$/u) ||
    !pr.baseRefOid?.match(/^[a-f0-9]{40}$/u)
  ) {
    return false;
  }
  const siblings = nodes.filter((c) => c.checkSuite?.databaseId === suite.databaseId);
  if (
    !siblings.every(
      (c) =>
        c.isRequired === false &&
        c.status === "COMPLETED" &&
        c.checkSuite?.workflowRun?.databaseId === run.databaseId,
    ) ||
    !siblings.some((c) => isOptionalCancelledCheck(c))
  ) {
    return false;
  }
  const job = AttemptJobSchema.omit({ runner_id: true })
    .extend({
      steps: z.array(
        z.object({
          name: z.string(),
          status: z.literal("completed"),
          conclusion: z.enum(["success", "skipped", "failure"]),
        }),
      ),
    })
    .parse(read(`actions/jobs/${check.databaseId}`));
  const failed = job.steps.filter((step) => step.conclusion === "failure");
  if (
    job.id !== check.databaseId ||
    job.name !== check.name ||
    job.run_id !== run.databaseId ||
    job.run_attempt !== run.runAttempt ||
    job.head_sha !== pr.headRefOid ||
    job.status !== "completed" ||
    job.conclusion !== "failure" ||
    failed.length !== 1 ||
    !/^(?:Verify (?:.+ )?report artifacts|Download (?:.+ )?report)$/u.test(failed[0]?.name ?? "") ||
    !job.steps.slice(job.steps.indexOf(failed[0]) + 1).some((step) => step.conclusion === "skipped")
  ) {
    return false;
  }
  const notes = z
    .array(
      z.object({ annotation_level: z.enum(["failure", "warning", "notice"]), message: z.string() }),
    )
    .max(99)
    .parse(read(`check-runs/${job.id}/annotations?per_page=100`));
  const errors = notes.filter((note) => note.annotation_level === "failure");
  const message = errors[0]?.message ?? "";
  const artifact =
    /^Unhandled error: Error: Missing or invalid ([\w.-]+) artifact$/u.exec(message)?.[1] ??
    /^Unable to download artifact\(s\): Artifact not found for name: ([\w.-]+)$/u.exec(
      message.split(/\r?\n/u, 1)[0],
    )?.[1];
  if (errors.length !== 1 || !artifact?.endsWith(`-${run.databaseId}-${run.runAttempt}`)) {
    return false;
  }
  const inventory = z
    .object({
      total_count: z.number().int(),
      artifacts: z.array(z.object({ name: z.string().min(1) })),
    })
    .parse(read(`actions/runs/${run.databaseId}/artifacts?per_page=100`));
  if (
    inventory.total_count !== inventory.artifacts.length ||
    inventory.artifacts.some((a) => a.name === artifact)
  ) {
    return false;
  }
  const path = run.file.path;
  const blob = z.object({
    type: z.literal("file"),
    path: z.literal(path),
    sha: z.string().regex(/^[\da-f]{40}$/u),
  });
  const workflow = (ref: string) => blob.parse(read(`contents/${path}?ref=${ref}`)).sha;
  return pr.headRefOid !== undefined && workflow(pr.baseRefOid) === workflow(pr.headRefOid);
}

function readPrRollup(
  args: ReturnType<typeof parseArgs>,
  attachment: NonNullable<ReturnType<typeof findRun>>,
  deadline: number,
  reads: { remaining: number },
  readRollup: ReturnType<typeof createPrRollupReader>,
  reconciled?: ReadonlyMap<number, string>,
  initial?: RollupPage,
) {
  const { run, runs } = attachment;
  const boundToPr = (candidate: RunListItem) =>
    candidate.event === "pull_request" &&
    candidate.head_sha === args.headSha &&
    candidate.pull_requests?.length === 1 &&
    candidate.pull_requests[0]?.number === args.pr &&
    candidate.pull_requests[0]?.head.sha === args.headSha;
  const replacement = new Map<number, { workflowId: number; checkSuiteId: number }>();
  const pendingEvidence = new Set<RollupCheck>();
  const ciBound =
    boundToPr(run) && run.workflow_id !== undefined && run.check_suite_id !== undefined;
  const workflowRuns = new Map<number, RunListItem>();
  const readWorkflowRun = (id: number, cache = workflowRuns) => {
    let evidence = cache.get(id);
    if (!evidence && reads.remaining > 0) {
      reads.remaining -= 1;
      evidence = RunListItemSchema.parse(
        execGhJson(["api", `repos/${args.repo}/actions/runs/${id}`], ghReadOptions(deadline)),
      );
      cache.set(id, evidence);
    }
    return evidence;
  };
  let nextPage = initial;
  while (true) {
    const pr = nextPage ?? readRollup(deadline).page;
    nextPage = undefined;
    const blocked = precheck(pr, args.headSha, true);
    if (blocked !== null) {
      return { exitCode: blocked };
    }
    if (pr.statusCheckRollup?.state === "SUCCESS") {
      return { pr, result: classifyRollup(pr.statusCheckRollup, reconciled) };
    }
    replacement.clear();
    const knownRuns = runs.size + workflowRuns.size;
    pendingEvidence.clear();
    const checks = (pr.statusCheckRollup?.contexts?.nodes ?? []).filter(
      (check) => !isOptionalCancelledCheck(check),
    );
    for (const check of checks) {
      const identity = checkRunIdentity(check);
      if (
        identity &&
        identity.workflowId !== run.workflow_id &&
        identity.event === "pull_request" &&
        check.conclusion === "CANCELLED" &&
        check.checkSuite?.databaseId !== undefined
      ) {
        let successor: { runId: number; suiteId: number } | undefined;
        for (const node of checks) {
          const next = checkRunIdentity(node);
          const suiteId = node.checkSuite?.databaseId;
          if (
            next?.workflowId === identity.workflowId &&
            next.event === identity.event &&
            next.runId > (successor?.runId ?? identity.runId) &&
            suiteId !== undefined
          ) {
            successor = { runId: next.runId, suiteId };
          }
        }
        if (successor) {
          const nextId = successor.runId;
          const next = readWorkflowRun(nextId);
          const previous = readWorkflowRun(identity.runId, runs);
          if (!next || !previous) {
            pendingEvidence.add(check);
          } else if (
            next.id === nextId &&
            next.workflow_id === identity.workflowId &&
            next.check_suite_id === successor.suiteId &&
            next.status === "completed" &&
            next.conclusion === "success" &&
            boundToPr(next) &&
            previous.id === identity.runId &&
            previous.workflow_id === identity.workflowId &&
            previous.check_suite_id === check.checkSuite.databaseId &&
            boundToPr(previous)
          ) {
            replacement.set(previous.id, {
              workflowId: identity.workflowId,
              checkSuiteId: previous.check_suite_id,
            });
          }
        }
      }
      if (
        !ciBound ||
        !identity ||
        identity.runId >= run.id ||
        identity.workflowId !== run.workflow_id ||
        identity.event !== "pull_request" ||
        check.checkSuite?.databaseId === undefined
      ) {
        continue;
      }
      let previous = runs.get(identity.runId);
      if (!previous) {
        if (reads.remaining === 0) {
          pendingEvidence.add(check);
          continue;
        }
        reads.remaining -= 1;
        previous = RunListItemSchema.parse(
          execGhJson(
            ["api", `repos/${args.repo}/actions/runs/${identity.runId}`],
            ghReadOptions(deadline),
          ),
        );
        runs.set(identity.runId, previous);
      }
      if (
        previous.id === identity.runId &&
        previous.workflow_id === run.workflow_id &&
        previous.check_suite_id !== undefined &&
        boundToPr(previous)
      ) {
        replacement.set(previous.id, {
          workflowId: previous.workflow_id,
          checkSuiteId: previous.check_suite_id,
        });
      }
    }
    if (runs.size + workflowRuns.size === knownRuns) {
      if (pendingEvidence.size > 0) {
        console.log(`STATUS evidence=PENDING deferred-checks=${pendingEvidence.size}`);
      }
      const result = classifyRollup(
        pr.statusCheckRollup,
        reconciled,
        replacement,
        pendingEvidence,
        args.admission
          ? (check) =>
              unavailableReport(check, pr, run.id, (path) =>
                execGhJson(
                  ["api", `repos/${args.repo}/${path}`, "-H", "Cache-Control: max-age=0"],
                  ghReadOptions(deadline),
                ),
              )
          : undefined,
      );
      return { pr, result };
    }
  }
}

const emit = (line: string, code: number) => {
  console.log(line);
  return code;
};
export async function pollUntilDeadline<T>({
  deadline,
  interval,
  poll,
  once = false,
  now = Date.now,
  wait = sleep,
}: {
  deadline: number | (() => number);
  interval: number;
  poll: () => T | undefined | Promise<T | undefined>;
  once?: boolean;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
}): Promise<T | undefined> {
  while (true) {
    const result = await poll();
    if (result !== undefined || once) {
      return result;
    }
    const remaining = (typeof deadline === "function" ? deadline() : deadline) - now();
    if (remaining <= 0) {
      return undefined;
    }
    await wait(Math.min(interval * 1000, remaining));
  }
}
function retry(phase: string, error: unknown) {
  const message = (error instanceof Error ? error.message : String(error)).replaceAll(/\s+/gu, " ");
  if (/\bProxy Authentication Required\b/iu.test(message)) {
    throw new Error(
      `PROXY-AUTH-FAILED phase=${phase} status=407 hint="Restart the watcher in an active run to obtain a new proxy grant."`,
    );
  }
  console.log(`RETRY phase=${phase} error=${message}`);
}

function precheck(pr: RollupPage, sha: string, midWait = false) {
  const state = (pr.state ?? "MISSING").toUpperCase();
  if (state !== "OPEN") {
    return emit(`PR-CLOSED state=${state}`, 10);
  }
  if (pr.headRefOid !== sha) {
    return emit(`HEAD-MOVED expected=${sha} actual=${pr.headRefOid}`, 11);
  }
  if (
    pr.mergeable === false ||
    (typeof pr.mergeable === "string" && pr.mergeable.toUpperCase() === "CONFLICTING")
  ) {
    return emit(
      `${midWait ? "CONFLICTING-MID-WAIT" : "CONFLICTING"} mergeable=CONFLICTING`,
      midWait ? 14 : 12,
    );
  }
  return null;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const readMetadata = createPrMetadataReader(args.repo);
  const readCiRun = createCiRunReader(args.repo, args.headSha, ghReadOptions);
  const readRollup = createPrRollupReader(
    args.pr,
    args.repo,
    (deadline) => readPr(args.pr, readMetadata, deadline),
    ghReadOptions,
    args.admission,
  );
  const attachDeadline = Date.now() + args.attachTimeout * 1000;
  const attachment = await pollUntilDeadline({
    deadline: attachDeadline,
    interval: args.interval,
    once: args.once,
    poll: () => {
      try {
        const blocked = precheck(readPr(args.pr, readMetadata), args.headSha);
        if (blocked !== null) {
          return { exitCode: blocked };
        }
        const candidate = findRun(
          args.repo,
          args.headSha,
          args.after,
          args.completion === "rollup" ? args.pr : undefined,
        );
        if (candidate) {
          const classification = classifyRunAttachment(
            candidate.run.id,
            readRun(args.repo, candidate.run.id),
            args.after,
          );
          if (classification.attach) {
            if (classification.warning) {
              console.log(classification.warning);
            }
            return candidate;
          }
        }
      } catch (error) {
        retry("attach", error);
      }
      return undefined;
    },
  });
  if (attachment === undefined) {
    return emit(
      'NO-RUN-ATTACHED hint="close/reopen re-fires CI; pr-ci-sweeper re-fires hourly at :07"',
      13,
    );
  }
  if ("exitCode" in attachment) {
    return attachment.exitCode;
  }
  const attached = attachment.run;
  const runId = attached.id;
  console.log(`ATTACHED run=${runId} url=https://github.com/${args.repo}/actions/runs/${runId}`);

  const windowMs = (args.timeout ?? Math.max(3600, args.interval + 60)) * 1000;
  let watchDeadline = Date.now() + windowMs;
  const pending = (checksPending: boolean, run?: RunStatus) => {
    if (
      args.timeout === undefined &&
      !args.once &&
      (checksPending || run?.status === "queued" || run?.status === "in_progress")
    ) {
      watchDeadline = Date.now() + windowMs;
    }
    return undefined;
  };
  let lastState = "NONE";
  let lastPending: number | "unknown" = 0;
  let pendingLabel = "pending";
  let detailedPoll = false;
  const watchResult = await pollUntilDeadline({
    deadline: () => watchDeadline,
    interval: args.interval,
    once: args.once,
    poll: () => {
      try {
        if (args.completion === "ci-run") {
          const currentPr = readPr(args.pr, readMetadata, watchDeadline);
          const blocked = precheck(currentPr, args.headSha, true);
          if (blocked !== null) {
            return blocked;
          }
          const run = RunStatusSchema.parse(readCiRun(runId, currentPr.url, watchDeadline));
          const result = classifyAttachedCiRun(run);
          const runStatus = run.status ?? "undefined";
          const runConclusion = run.conclusion ?? "pending";
          console.log(`STATUS run=${runStatus} conclusion=${runConclusion} ${formatRunJobs(run)}`);
          if (result.verdict === "FAILING") {
            return emit(`FAILING checks=CI workflow (${result.conclusion})`, 15);
          }
          if (result.verdict === "GREEN") {
            return emit("GREEN", 0);
          }
          return pending(false, run);
        }
        const initial = readRollup(watchDeadline, detailedPoll);
        const summary = initial.page;
        const blocked = precheck(summary, args.headSha, true);
        if (blocked !== null) {
          return blocked;
        }
        lastState = summary.statusCheckRollup?.state ?? "NONE";
        const detailedObservation =
          initial.details && ["FAILURE", "ERROR", "PENDING"].includes(lastState);
        if (!detailedObservation && !["FAILURE", "ERROR"].includes(lastState)) {
          const run = readRun(args.repo, runId, watchDeadline);
          if (run.status === "completed" && run.conclusion !== "success") {
            return emit(`FAILING checks=CI workflow (${run.conclusion ?? "unknown"})`, 15);
          }
          if (
            lastState !== "PENDING" ||
            run.status !== "completed" ||
            run.conclusion !== "success"
          ) {
            detailedPoll = false;
            pendingLabel = "github_pending";
            lastPending = githubPendingCount(summary.statusCheckRollup);
            console.log(
              `STATUS rollup=${lastState === "SUCCESS" ? "green" : "pending"} github_rollup=${lastState} github_pending=${lastPending}`,
            );
            if (lastState === "SUCCESS" && run.status === "completed") {
              const current = readRollup(watchDeadline, false).page;
              const moved = precheck(current, args.headSha, true);
              if (moved !== null) {
                return moved;
              }
              lastState = current.statusCheckRollup?.state ?? "NONE";
              lastPending = githubPendingCount(current.statusCheckRollup);
              if (lastState === "SUCCESS") {
                return emit("GREEN", 0);
              }
            }
            return pending(lastState === "PENDING", run);
          }
        }
        detailedPoll = true;
        const reads = { remaining: MAX_EVIDENCE_READS_PER_POLL };
        let observed = readPrRollup(
          args,
          attachment,
          watchDeadline,
          reads,
          readRollup,
          undefined,
          detailedObservation ? summary : undefined,
        );
        if ("exitCode" in observed) {
          return observed.exitCode;
        }
        let { pr, result } = observed;
        lastState = pr.statusCheckRollup?.state ?? "NONE";
        lastPending = result.pendingCount;
        pendingLabel = "pending";
        let run =
          result.verdict === "FAILING" ? undefined : readRun(args.repo, runId, watchDeadline);
        if (
          result.verdict === "PENDING" &&
          result.pendingCount > 0 &&
          run?.status === "completed" &&
          run.conclusion === "success" &&
          pr.statusCheckRollup
        ) {
          const reconciled = readQueuedPlaceholderEvidence(
            args.repo,
            args.headSha,
            attached,
            pr.statusCheckRollup,
            watchDeadline,
          );
          if (reconciled.size > 0) {
            observed = readPrRollup(args, attachment, watchDeadline, reads, readRollup, reconciled);
            if ("exitCode" in observed) {
              return observed.exitCode;
            }
            ({ pr, result } = observed);
            run =
              result.verdict === "FAILING" ? undefined : readRun(args.repo, runId, watchDeadline);
          }
        }
        lastState = pr.statusCheckRollup?.state ?? "NONE";
        lastPending = result.pendingCount;
        detailedPoll =
          ["FAILURE", "ERROR"].includes(lastState) ||
          (lastState === "PENDING" && run?.status === "completed" && run.conclusion === "success");
        console.log(
          `STATUS rollup=${result.verdict.toLowerCase()} github_rollup=${lastState} pending=${lastPending} superseded=${result.supersededCount}`,
        );
        if (result.verdict === "FAILING") {
          return emit(`FAILING checks=${result.failingNames.join(", ")}`, 15);
        }
        if (run?.status === "completed" && run.conclusion !== "success") {
          return emit(`FAILING checks=CI workflow (${run.conclusion ?? "unknown"})`, 15);
        }
        if (
          result.verdict === "GREEN" &&
          run?.status === "completed" &&
          run.conclusion === "success"
        ) {
          const moved = precheck(readPr(args.pr, readMetadata, watchDeadline), args.headSha, true);
          if (moved !== null) {
            return moved;
          }
          return emit("GREEN", 0);
        }
        return pending(result.pendingCount > 0, run);
      } catch (error) {
        retry("watch", error);
      }
      return undefined;
    },
  });
  if (watchResult !== undefined) {
    return watchResult;
  }
  return emit(
    args.completion === "rollup"
      ? `TIMEOUT github_rollup=${lastState} ${pendingLabel}=${lastPending}`
      : "TIMEOUT completion=ci-run",
    16,
  );
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
