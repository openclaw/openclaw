#!/usr/bin/env -S node --import tsx
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { isRetryableGhJsonErrorMessage } from "./ci-run-timings.mjs";
import {
  visitTimingCapture,
  writeTimingCapture,
  timingRunSchema,
  type CapturedTimingRun,
  type TimingSource,
} from "./lib/ci-test-timings-capture.mts";
import {
  createTestTimingRefit,
  refitTestTimings,
  type CiTimingRun,
} from "./lib/ci-test-timings-refit.mts";
import { CI_TIMING_PROFILES, ciTestTimingsSchema } from "./lib/ci-test-timings-schema.mts";
import { parsePositiveInt } from "./lib/numeric-options.mjs";
import { execPlainGhAsync } from "./lib/plain-gh.mjs";

class UnavailableTimingRunError extends Error {}

const jobPageSchema = z.object({
  total_count: z.number().int().nonnegative(),
  jobs: z.array(
    z.object({
      id: z.number().int().positive(),
      run_id: z.number().int().positive(),
      run_attempt: z.number().int().positive(),
      head_sha: z.string().regex(/^[a-f0-9]{40}$/u),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      started_at: z.iso.datetime(),
      completed_at: z.iso.datetime().nullable(),
      labels: z.array(z.string()),
    }),
  ),
});

type TimingJob = z.infer<typeof jobPageSchema>["jobs"][number] & {
  kind: CiTimingRun["logs"][number]["kind"];
};

type JobPageResponse = { payload: z.infer<typeof jobPageSchema>; observedAt: number };

async function readGh(args: string[]): Promise<string>;
async function readGh(args: string[], json: true): Promise<unknown>;
async function readGh(args: string[], json = false): Promise<unknown> {
  const retryDelays = [1000, 3000, 6000];
  for (let attempt = 0; ; attempt += 1) {
    try {
      const text = await execPlainGhAsync(args, {
        timeout: 120_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return json ? JSON.parse(text) : text;
    } catch (error) {
      const detail =
        error instanceof Error
          ? `${(error as NodeJS.ErrnoException).code ?? ""} ${error.message}`
          : String(error);
      const retryable =
        (json && error instanceof SyntaxError) || isRetryableGhJsonErrorMessage(detail);
      if (attempt === retryDelays.length || !retryable) {
        throw new Error(`GitHub read failed (${args.join(" ")}): ${detail.trim()}`, {
          cause: error,
        });
      }
      await setTimeout(retryDelays[attempt]);
    }
  }
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      runs: { type: "string", default: "5" },
      "tooling-run": { type: "string", multiple: true },
      repo: { type: "string", default: "openclaw/openclaw" },
      "dry-run": { type: "boolean", default: false },
      capture: { type: "string" },
      replay: { type: "string" },
      out: {
        type: "string",
        default: fileURLToPath(new URL("../config/ci-test-timings.json", import.meta.url)),
      },
    },
  });
  const count = parsePositiveInt(values.runs, "--runs");
  const toolingRunIds = [
    ...new Set((values["tooling-run"] ?? []).map((id) => parsePositiveInt(id, "--tooling-run"))),
  ];
  if (
    (values.capture && (values.replay || values["dry-run"])) ||
    (values.replay && toolingRunIds.length > 0) ||
    (values.capture && path.resolve(values.capture) === path.resolve(values.out))
  ) {
    throw new Error(
      "Use --capture or --replay separately; capture must not overwrite --out or use --dry-run.",
    );
  }
  const repo = z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/u)
    .parse(values.repo);
  const readPrevious = () => {
    try {
      return ciTestTimingsSchema.parse(JSON.parse(readFileSync(values.out, "utf8")));
    } catch {
      return undefined;
    }
  };
  let previous = values.replay ? readPrevious() : undefined;
  const changedUiCounts: number[] = [];
  const replayRuns: Omit<CapturedTimingRun, "logs">[] = [];
  let replay:
    | {
        refit: ReturnType<typeof createTestTimingRefit>;
        contributors: ReturnType<typeof createTestTimingRefit>;
        seedTooling: boolean;
      }
    | undefined;
  const capture = values.replay
    ? await visitTimingCapture(values.replay, {
        header(metadata) {
          if (metadata.repository !== repo) {
            throw new Error(
              "Timing capture repository does not match --repo. No timing file written.",
            );
          }
          replay = {
            refit: createTestTimingRefit(previous, { seedTooling: metadata.seedTooling }),
            contributors: createTestTimingRefit(undefined, { seedTooling: metadata.seedTooling }),
            seedTooling: metadata.seedTooling,
          };
        },
        run(run) {
          replay!.refit.addRun(forRefit(run, true));
          if (replay!.seedTooling || run.source === "main") {
            replay!.contributors.addRun(forRefit(run));
          }
          const { logs: _logs, ...metadata } = run;
          replayRuns.push(metadata);
        },
      })
    : undefined;
  const seedTooling = capture?.seedTooling ?? toolingRunIds.length > 0;
  const upper = capture?.upper ?? new Date().toISOString();
  const lower = capture?.lower ?? new Date(Date.parse(upper) - 7 * 86_400_000).toISOString();
  const inWindow = (timestamp: string) =>
    Date.parse(timestamp) >= Date.parse(lower) && Date.parse(timestamp) <= Date.parse(upper);
  const runSchema = timingRunSchema.extend({
    created_at: z.iso.datetime().refine(inWindow, "created_at is outside the frozen UTC window"),
  });
  const revision =
    values.capture || values.replay
      ? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
      : undefined;
  if (revision) {
    console.log(`Collector revision: ${capture?.collectorRevision ?? revision}`);
    if (capture) {
      console.log(`Replay revision: ${revision}`);
    }
  }
  console.log(`Frozen UTC window: ${lower} through ${upper} (7 days).\n`);
  console.log("Release workflow SHAs identify tooling, not the measured target.\n");
  console.log(
    "PR compact and tooling measurements execute the merge-ref; workflow/job SHAs identify the PR head.\n",
  );
  console.log(
    "| Source | Run | Attempts | Workflow SHA | Created (UTC) | Workflow result | Run profiles | Timing jobs |\n| --- | ---: | --- | --- | --- | --- | --- | ---: |",
  );
  const logFlags =
    !capture && (await readGh(["api", "--help"])).includes("--allow-escape-sequences")
      ? ["--allow-escape-sequences"]
      : [];
  const runs: CapturedTimingRun[] = [];
  const seenRuns = new Map<number, string>();
  const seenJobs = new Map<number, string>();
  async function readJobPage(
    runId: number,
    attempt: number,
    page: number,
  ): Promise<JobPageResponse> {
    const payload = jobPageSchema.parse(
      await readGh(
        [
          "api",
          `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
        ],
        true,
      ),
    );
    return { payload, observedAt: Date.now() };
  }
  function prefetchJobPage(runId: number, attempt: number, page: number) {
    return readJobPage(runId, attempt, page).then(
      (value) => ({ status: "fulfilled", value }) as const,
      (reason: unknown) => ({ status: "rejected", reason }) as const,
    );
  }
  async function readRunInventory(
    run: z.infer<typeof runSchema>,
    source: TimingSource,
    jobIdentities: Map<number, string>,
    pageLookahead: number,
    signal?: AbortSignal,
  ) {
    const jobsByAttempt: TimingJob[][] = [];
    let afterCutoff = false;
    let pages = 0;
    for (let attempt = 1; attempt <= run.run_attempt; attempt += 1) {
      const timingJobs: TimingJob[] = [];
      jobsByAttempt.push(timingJobs);
      const jobIds = new Set<number>();
      let total: number | undefined;
      const pendingPages = new Map<number, Promise<PromiseSettledResult<JobPageResponse>>>();
      const requestPage = (page: number) => {
        signal?.throwIfAborted();
        if (pages >= 25) {
          throw new Error(`Job pagination limit reached for run ${run.id}`);
        }
        pages += 1;
        const request = prefetchJobPage(run.id, attempt, page);
        pendingPages.set(page, request);
        return request;
      };
      try {
        for (let page = 1; page <= 25; page += 1) {
          let response: JobPageResponse;
          try {
            const result = await (pendingPages.get(page) ?? requestPage(page));
            pendingPages.delete(page);
            if (result.status === "rejected") {
              throw result.reason;
            }
            response = result.value;
          } catch (error) {
            if (
              error instanceof Error &&
              /(?:^|\n)(?:gh: [^\r\n]*\(HTTP 5\d\d\)|error: github returned status 5\d\d)\s*$/iu.test(
                error.message,
              )
            ) {
              throw new UnavailableTimingRunError(error.message, { cause: error });
            }
            throw error;
          }
          const { payload, observedAt } = response;
          if (total !== undefined && total !== payload.total_count) {
            throw new Error(`Job pagination changed for run ${run.id} attempt ${attempt}`);
          }
          total = payload.total_count;
          for (const job of payload.jobs) {
            if (
              job.run_id !== run.id ||
              job.run_attempt !== attempt ||
              job.head_sha !== run.head_sha
            ) {
              throw new Error(
                `Job ${job.id} run_id/run_attempt/head_sha does not match its cohort`,
              );
            }
            const identity = JSON.stringify(job);
            if (jobIdentities.has(job.id) && jobIdentities.get(job.id) !== identity) {
              throw new Error(`Job ${job.id} changed during pagination`);
            }
            jobIds.add(job.id);
            if (jobIdentities.has(job.id)) {
              continue;
            }
            jobIdentities.set(job.id, identity);
            if (job.conclusion !== "success") {
              continue;
            }
            if (
              job.status !== "completed" ||
              !job.completed_at ||
              Date.parse(job.started_at) < Date.parse(lower) ||
              Date.parse(job.completed_at) < Date.parse(job.started_at) ||
              Date.parse(job.completed_at) > observedAt
            ) {
              throw new Error(
                `Successful job ${job.id} is not completed inside the frozen UTC window`,
              );
            }
            afterCutoff ||= Date.parse(job.completed_at) > Date.parse(upper);
            const compactJob = /^checks-node-(?:changed-(?:config-)?)?compact-/u.test(job.name);
            const directJob = /^checks-node-changed(?:-[1-9]\d*)?(?: \((?:node|bun)\))?$/u.test(
              job.name,
            );
            const extensionJob =
              /^checks-node-changed-extensions-(?:bundle-\d+|config(?:-\d+)?)(?: \(node\)| \(bun\))?$/u.test(
                job.name,
              );
            const kind =
              source === "packed-release"
                ? compactJob
                  ? "compact"
                  : job.name.startsWith("checks-node-release-packed-")
                    ? "release-packed"
                    : undefined
                : source === "release"
                  ? /(?:^| \/ )Repo E2E \(Gateway \d+\/\d+\)$/u.test(job.name)
                    ? "repoE2e"
                    : undefined
                  : source === "tooling"
                    ? directJob
                      ? "direct"
                      : compactJob
                        ? "tooling"
                        : undefined
                    : source === "main" &&
                        /^checks-ui-e2e(?:-real-gateway)?(?: \(\d+\/\d+\))?$/u.test(job.name)
                      ? "uiE2e"
                      : compactJob || extensionJob
                        ? "compact"
                        : source === "pull-request" && directJob
                          ? "direct"
                          : undefined;
            if (kind) {
              timingJobs.push({ ...job, kind });
            }
          }
          if (jobIds.size === total) {
            break;
          }
          if (jobIds.size > total || payload.jobs.length === 0 || page === 25) {
            throw new Error(`Job pagination incomplete for run ${run.id} attempt ${attempt}`);
          }
          const lastPrefetchPage =
            page + Math.min(pageLookahead, Math.ceil((total - jobIds.size) / 100));
          for (let nextPage = page + 1; nextPage <= lastPrefetchPage; nextPage += 1) {
            if (!pendingPages.has(nextPage)) {
              if (pages >= 25) {
                break;
              }
              void requestPage(nextPage);
            }
          }
        }
      } finally {
        await Promise.all(pendingPages.values());
      }
    }
    return { jobsByAttempt, afterCutoff };
  }
  function prefetchRunInventory(
    run: z.infer<typeof runSchema>,
    source: TimingSource,
    pageLookahead = 3,
    signal?: AbortSignal,
  ) {
    const jobIdentities = new Map<number, string>();
    const result = readRunInventory(run, source, jobIdentities, pageLookahead, signal).then(
      (value) => ({ status: "fulfilled", value }) as const,
      (reason: unknown) => ({ status: "rejected", reason }) as const,
    );
    return { jobIdentities, result };
  }
  async function readRun(
    run: z.infer<typeof runSchema>,
    source: TimingSource,
    prefetched = prefetchRunInventory(run, source),
  ) {
    const inventory = await prefetched.result;
    for (const [id, identity] of prefetched.jobIdentities) {
      if (seenJobs.has(id) && seenJobs.get(id) !== identity) {
        throw new Error(`Job ${id} changed during pagination`);
      }
      seenJobs.set(id, identity);
    }
    if (inventory.status === "rejected") {
      throw inventory.reason;
    }
    const { jobsByAttempt, afterCutoff } = inventory.value;
    if (afterCutoff) {
      return null;
    }
    const logs: CiTimingRun["logs"] = [];
    for (const [index, timingJobs] of jobsByAttempt.entries()) {
      const attempt = index + 1;
      const attemptLogs = await Promise.allSettled(
        timingJobs.map(async (job) => {
          console.error(`[ci-timings] ${run.id} attempt ${attempt}: ${job.name}`);
          let text: string;
          try {
            text = await readGh(["api", `repos/${repo}/actions/jobs/${job.id}/logs`, ...logFlags]);
          } catch (error) {
            if (
              error instanceof Error &&
              /^[^\r\n]+\r?\n(?:gh: (?:HTTP 404|[^\r\n]*\(HTTP 404\))|error: github returned status 404)\s*$/iu.test(
                error.message,
              )
            ) {
              throw new UnavailableTimingRunError(error.message, { cause: error });
            }
            throw error;
          }
          return { kind: job.kind, labels: job.labels, text };
        }),
      );
      const failure =
        attemptLogs.find(
          (result) =>
            result.status === "rejected" && !(result.reason instanceof UnavailableTimingRunError),
        ) ?? attemptLogs.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") {
        throw failure.reason;
      }
      for (const result of attemptLogs) {
        if (result.status === "fulfilled") {
          logs.push(result.value);
        }
      }
    }
    const { conclusion } = run;
    if (conclusion !== "success" && conclusion !== "failure") {
      throw new Error(`Run ${run.id} has no usable conclusion`);
    }
    const timingRun: CapturedTimingRun = { ...run, conclusion, source, logs };
    const { contributingRunIds } = refitTestTimings([forRefit(timingRun)]);
    const profiles = Object.entries(contributingRunIds)
      .filter(([, ids]) => ids.length > 0)
      .map(([profile]) => profile);
    const attempts = run.run_attempt === 1 ? "1" : `1-${run.run_attempt}`;
    console.log(
      `| ${source} | ${run.id} | ${attempts} | ${run.head_sha} | ${run.created_at} | ${run.conclusion} | ${profiles.join(", ") || "none"} | ${logs.length} |`,
    );
    return { run: timingRun, contributingRunIds };
  }
  function forRefit(run: CapturedTimingRun, excludeChangedUi = false): CiTimingRun {
    const changedUiFiles =
      excludeChangedUi && run.logs.some((log) => log.kind === "uiE2e")
        ? execFileSync(
            "git",
            ["diff", "--no-renames", "--name-only", "-z", run.head_sha, "--", "ui", "extensions"],
            { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
          )
            .split("\0")
            .filter((file) => /\.e2e\.test\.[cm]?[jt]sx?$/u.test(file))
        : [];
    if (changedUiFiles.length > 0) {
      changedUiCounts.push(changedUiFiles.length);
    }
    return {
      id: run.id,
      createdAt: run.created_at,
      logs: run.logs,
      completeInventory:
        (run.source === "main" || run.source === "release") && run.conclusion === "success",
      selectedInventory:
        run.source === "pull-request" ||
        run.source === "packed-release" ||
        run.source === "tooling",
      changedUiFiles,
      ...(run.source === "pull-request" ? { pullRequestMergeRef: true } : {}),
    };
  }
  function validateContributors(
    fresh = refitTestTimings(
      runs.filter((run) => seedTooling || run.source === "main").map((run) => forRefit(run)),
      undefined,
      { seedTooling },
    ),
  ) {
    const ids = new Set(CI_TIMING_PROFILES.flatMap((profile) => fresh.contributingRunIds[profile]));
    if (seedTooling) {
      if (
        fresh.contributingRunIds.toolingBlacksmith.length +
          fresh.contributingRunIds.toolingGithub.length +
          fresh.contributingRunIds.toolingBoat.length ===
        0
      ) {
        throw new Error(
          "Explicit PR runs supplied no complete tooling measurements. No timing file written.",
        );
      }
    } else if (
      ids.size < 2 ||
      (Object.values(fresh.timings.compactGroupSeconds).every(
        (profile) => Object.keys(profile).length === 0,
      ) &&
        Object.values(fresh.timings.runtimePlacementTimings).every(
          (profile) => profile.length === 0,
        ))
    ) {
      throw new Error(
        `Found ${ids.size} independent main compact contributors. Need at least two and a newly eligible compact measurement in the frozen UTC window; retry after main CI has successful timing jobs. No timing file written.`,
      );
    }
  }
  async function sampleWorkflow(workflow: string, source: TimingSource) {
    const event =
      source === "main"
        ? "schedule"
        : source === "pull-request"
          ? "pull_request"
          : "workflow_dispatch";
    const completedRuns =
      source === "main" || source === "packed-release" || source === "pull-request";
    const pageSize = 100;
    const pageSchema = z
      .object({
        total_count: z.number().int().nonnegative(),
        workflow_runs: z
          .array(
            runSchema.extend({
              conclusion: completedRuns ? z.string().nullable() : z.literal("success"),
              event: z.literal(event),
              head_branch: source === "main" ? z.literal("main") : z.string().min(1),
            }),
          )
          .max(pageSize, "Run page exceeds requested size"),
      })
      .refine(
        (page) => page.workflow_runs.length <= page.total_count,
        "Run page exceeds reported total",
      );
    const query = new URLSearchParams({
      ...(source === "main" ? { branch: "main" } : {}),
      event,
      status: completedRuns ? "completed" : "success",
      created: `${lower}..${upper}`,
      per_page: String(pageSize),
    });
    const listed = new Set<number>();
    let listedRows = 0;
    let sampled = 0;
    let expectedTotal: number | undefined;
    const maxPages = Math.min(25, Math.ceil(1000 / pageSize));
    for (let page = 1; page <= maxPages; page += 1) {
      const payload = pageSchema.parse(
        await readGh(
          ["api", `repos/${repo}/actions/workflows/${workflow}/runs?${query}&page=${page}`],
          true,
        ),
      );
      expectedTotal ??= payload.total_count;
      listedRows += payload.workflow_runs.length;
      if (listedRows > 1000) {
        throw new Error(`Run pagination limit reached for ${workflow}; reduce --runs`);
      }
      for (let offset = 0; offset < payload.workflow_runs.length;) {
        const batch = payload.workflow_runs.slice(offset, offset + Math.min(4, count - sampled));
        offset += batch.length;
        const candidateIds = [
          ...new Set(
            batch
              .filter(
                (run) =>
                  !seenRuns.has(run.id) &&
                  (run.conclusion === "success" || run.conclusion === "failure"),
              )
              .map((run) => run.id),
          ),
        ];
        const inventoryController = new AbortController();
        const pageLookahead = Math.min(3, Math.floor(4 / candidateIds.length));
        const inventories = new Map(
          candidateIds.map((id) => [
            id,
            prefetchRunInventory(
              batch.find((run) => run.id === id)!,
              source,
              pageLookahead,
              inventoryController.signal,
            ),
          ]),
        );
        try {
          for (const run of batch) {
            listed.add(run.id);
            const identity = JSON.stringify(run);
            if (seenRuns.has(run.id) && seenRuns.get(run.id) !== identity) {
              throw new Error(`Run ${run.id} changed during pagination`);
            }
            if (seenRuns.has(run.id)) {
              continue;
            }
            seenRuns.set(run.id, identity);
            if (run.conclusion !== "success" && run.conclusion !== "failure") {
              continue;
            }
            let timingRun: Awaited<ReturnType<typeof readRun>>;
            try {
              timingRun = await readRun(run, source, inventories.get(run.id));
            } catch (error) {
              if (!(error instanceof UnavailableTimingRunError)) {
                throw error;
              }
              console.log(`Skipped unavailable ${source} run ${run.id}: ${error.message}`);
              continue;
            }
            if (timingRun === null) {
              console.error(
                `Skipped ${source} run ${run.id}: jobs completed after frozen UTC cutoff ${upper}.`,
              );
              continue;
            }
            const { contributingRunIds } = timingRun;
            const compact = CI_TIMING_PROFILES.some(
              (profile) => contributingRunIds[profile].length > 0,
            );
            const contributes =
              source === "main" || source === "packed-release"
                ? compact
                : source === "pull-request"
                  ? compact ||
                    contributingRunIds.toolingBlacksmith.length +
                      contributingRunIds.toolingGithub.length +
                      contributingRunIds.toolingBoat.length >
                      0
                  : contributingRunIds.repoE2e.length > 0;
            if (contributes) {
              runs.push(timingRun.run);
              sampled += 1;
              if (sampled === count) {
                return;
              }
            }
          }
        } finally {
          inventoryController.abort();
          await Promise.all([...inventories.values()].map((inventory) => inventory.result));
        }
      }
      if (listed.size >= expectedTotal) {
        return;
      }
      if (payload.workflow_runs.length === 0) {
        throw new Error(`Run pagination incomplete for ${workflow}`);
      }
    }
    throw new Error(`Run pagination limit reached for ${workflow}; reduce --runs`);
  }
  if (capture) {
    validateContributors(replay!.contributors.finish());
  } else if (seedTooling) {
    const toolingRunSchema = runSchema.extend({
      conclusion: z.literal("success"),
      path: z.literal(".github/workflows/ci.yml"),
      event: z.literal("pull_request"),
    });
    for (const id of toolingRunIds) {
      const run = toolingRunSchema.parse(
        await readGh(["api", `repos/${repo}/actions/runs/${id}`], true),
      );
      if (run.id !== id) {
        throw new Error(`Requested tooling run ${id} returned run ${run.id}`);
      }
      const timingRun = await readRun(run, "tooling");
      if (timingRun === undefined) {
        throw new Error(`Requested tooling run ${id} is a runtime trial. No timing file written.`);
      }
      if (timingRun === null) {
        throw new Error(
          `Requested tooling run ${id} has jobs completed after frozen UTC cutoff ${upper}.`,
        );
      }
      runs.push(timingRun.run);
    }
    validateContributors();
  } else {
    await sampleWorkflow("ci.yml", "main");
    validateContributors();
    for (const workflow of [
      "openclaw-release-checks.yml",
      "openclaw-qa-docker-suites.yml",
      "openclaw-qa-live-suites.yml",
    ]) {
      await sampleWorkflow(workflow, "release");
    }
    await sampleWorkflow("ci.yml", "packed-release");
    await sampleWorkflow("ci.yml", "pull-request");
  }
  if (values.capture) {
    const logCount = runs.reduce((total, run) => total + run.logs.length, 0);
    const logCodeUnits = runs.reduce(
      (total, run) => run.logs.reduce((sum, log) => sum + log.text.length, total),
      0,
    );
    console.error(
      `[ci-timings] writing capture: ${runs.length} cohorts, ${logCount} logs, ${logCodeUnits} log code units`,
    );
    writeTimingCapture(values.capture, {
      version: 1,
      complete: true,
      repository: repo,
      collectorRevision: revision,
      lower,
      upper,
      seedTooling,
      runs,
    });
    console.log(`Captured ${runs.length} timing cohorts; no timing file written.`);
    return;
  }
  const timingRuns = capture ? [] : runs.map((run) => forRefit(run, true));
  for (const excludedCount of changedUiCounts) {
    console.log(`UI file samples excluded after source changes: ${excludedCount}`);
  }
  const measuredRuns = capture ? replayRuns : runs;
  const packedReleaseRunIds = new Set(
    measuredRuns.filter((run) => run.source === "packed-release").map((run) => run.id),
  );
  if (!capture) {
    previous = readPrevious();
  }
  const { timings, changes, runIds, contributingRunIds, rejectedWorkerKeys, parentSamples } =
    replay?.refit.finish() ??
    refitTestTimings(timingRuns, previous, {
      seedTooling,
    });
  const { blacksmith, github, boat, toolingBlacksmith, toolingGithub, toolingBoat } =
    contributingRunIds;
  const prRunIds = new Set(
    measuredRuns.filter((run) => run.source === "pull-request").map((run) => run.id),
  );
  const mainBlacksmith = blacksmith.filter(
    (id) => !prRunIds.has(id) && !packedReleaseRunIds.has(id),
  );
  const mainGithub = github.filter((id) => !prRunIds.has(id) && !packedReleaseRunIds.has(id));
  const mainBoat = boat.filter((id) => !prRunIds.has(id) && !packedReleaseRunIds.has(id));
  const mainContributors = new Set([...mainBlacksmith, ...mainGithub, ...mainBoat]);
  console.log(
    `\nIndependent main compact contributors: ${mainContributors.size} (Blacksmith: ${mainBlacksmith.length}; GitHub: ${mainGithub.length}; Boat: ${mainBoat.length}). Release Gateway contributors: ${contributingRunIds.repoE2e.length}.\n`,
  );
  console.log(
    `Independent PR compact contributors: ${new Set([...blacksmith, ...github, ...boat].filter((id) => prRunIds.has(id))).size}; merge-ref samples never prune absent timings.\n`,
  );
  console.log(
    `Independent packed release contributors: ${new Set([...blacksmith, ...github, ...boat].filter((id) => packedReleaseRunIds.has(id))).size}; partial inventories never prune absent timings.\n`,
  );
  console.log(
    `Independent tooling contributors: ${new Set([...toolingBlacksmith, ...toolingGithub, ...toolingBoat]).size} (Blacksmith: ${toolingBlacksmith.length}; GitHub: ${toolingGithub.length}; Boat: ${toolingBoat.length}).${seedTooling ? " Explicit tooling seed; single-run measurements allowed." : ""}\n`,
  );
  ciTestTimingsSchema.parse(timings);
  for (const profile of CI_TIMING_PROFILES) {
    for (const key of rejectedWorkerKeys[profile]) {
      console.error(`[ci-timings] retained ${profile} ${key}: ambiguous or mixed worker ceilings`);
    }
  }
  console.log(
    `Sampled CI and release-check runs with successful timing jobs: ${runIds.join(", ")}\n`,
  );
  const changedKeys = new Set(changes.map((change) => change.key));
  const changedParents = parentSamples.filter((sample) =>
    changedKeys.has(`compactGroupSeconds.${sample.profile}.${sample.parent}`),
  );
  if (changedParents.length > 0) {
    console.log(
      "Run-level parent samples collapse retries before cross-run filtering; incomplete generations do not contribute.\n",
    );
    console.log(
      "| Run | Profile | Generation | Observed/expected parts | Summed seconds | Run parent seconds |\n| ---: | --- | --- | ---: | ---: | ---: |",
    );
    for (const sample of changedParents) {
      console.log(
        `| ${sample.runId} | ${sample.profile} | ${sample.generationKey} | ${sample.observedParts}/${sample.expectedParts} | ${sample.summedSeconds} | ${sample.runParentSeconds ?? "—"} |`,
      );
    }
    console.log("");
  }
  console.log("| Key | Old seconds | New seconds | Delta |\n| --- | ---: | ---: | ---: |");
  for (const change of changes) {
    const delta =
      change.next === undefined
        ? "removed"
        : change.old === undefined || change.old === 0
          ? "new"
          : `${(((change.next - change.old) / change.old) * 100).toFixed(1)}%`;
    console.log(`| ${change.key} | ${change.old ?? "—"} | ${change.next ?? "—"} | ${delta} |`);
  }
  if (changes.length === 0) {
    console.log("\nNo timing changes exceed the 15% write threshold.");
  } else if (!values["dry-run"]) {
    mkdirSync(path.dirname(values.out), { recursive: true });
    writeFileSync(values.out, `${JSON.stringify(timings, null, 2)}\n`);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error("[ci-timings] FAILED (exit 1)");
  process.exitCode = 1;
}
