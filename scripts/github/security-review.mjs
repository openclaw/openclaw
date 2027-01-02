#!/usr/bin/env node

import { appendFile } from "node:fs/promises";
import {
  ActionsJobInventory,
  actionsJobsMatchAttempt,
  canRetainOmittedActionsJob,
  verifiedActionsAttempt,
  workflowAttemptMatches,
} from "./actions-attempt.mjs";
import { reviewDependencyChanges } from "./dependency-guard.mjs";
import {
  ObsoleteReviewError,
  assertGuardUnchanged,
  failGuard,
  findMaintainerApproval,
  readGuardReview,
  securityReviewContracts,
} from "./guard-review.mjs";
import {
  GitHubCiEvidenceError,
  GitHubDiffDataError,
  GitHubNoticePublicationError,
  GitHubRateLimitError,
  GitHubReadTimeoutError,
  GitHubStatusFailurePublishedError,
  GitHubStatusPublicationError,
  publishGuardStatus,
  withSecurityReviewRecovery,
} from "./guard-shared.mjs";
import { reviewSchemaFloorChanges } from "./schema-floor-guard.mjs";
import { reviewSecuritySensitiveChanges } from "./security-sensitive-guard.mjs";

const observedCiRuns = new Map();
const ciObservationsEnv = "OPENCLAW_SECURITY_REVIEW_CI_OBSERVATIONS";
let observedCiHead;

function hasCiRunIdentity(run) {
  return (
    Number.isSafeInteger(run?.id) &&
    run.id > 0 &&
    Number.isSafeInteger(run.run_number) &&
    run.run_number > 0 &&
    Number.isSafeInteger(run.run_attempt) &&
    run.run_attempt > 0
  );
}

function loadCiObservations(headSha) {
  if (observedCiHead !== undefined) {
    if (observedCiHead !== headSha) {
      throw new GitHubCiEvidenceError("The CI observation head changed during security review.");
    }
    return;
  }
  const serialized = process.env[ciObservationsEnv];
  if (serialized) {
    let state;
    try {
      state = JSON.parse(serialized);
    } catch (error) {
      throw new GitHubCiEvidenceError("Invalid CI observation handoff.", { cause: error });
    }
    if (
      !state ||
      typeof state !== "object" ||
      Object.keys(state).length !== 2 ||
      typeof state.head !== "string" ||
      !/^[a-f0-9]{40}$/u.test(state.head) ||
      !Array.isArray(state.runs) ||
      state.runs.some(
        (entry) =>
          !hasCiRunIdentity(entry) ||
          Object.keys(entry).length !== 4 ||
          typeof entry.skipped !== "boolean",
      ) ||
      new Set(state.runs.map((entry) => entry.id)).size !== state.runs.length ||
      new Set(state.runs.map((entry) => entry.run_number)).size !== state.runs.length
    ) {
      throw new GitHubCiEvidenceError("Invalid CI observation handoff.");
    }
    if (state.head === headSha) {
      for (const entry of state.runs) {
        observedCiRuns.set(entry.id, entry);
      }
    }
  }
  observedCiHead = headSha;
}

async function writeCiObservations() {
  if (process.env.OPENCLAW_SECURITY_REVIEW_MODE !== "prepare" || !process.env.GITHUB_OUTPUT) {
    return;
  }
  const head =
    observedCiHead ??
    currentReview?.pullRequest.head.sha ??
    process.env.OPENCLAW_SECURITY_REVIEW_HEAD_SHA;
  if (!/^[a-f0-9]{40}$/u.test(head ?? "")) {
    throw new GitHubCiEvidenceError("Invalid CI observation head.");
  }
  const serialized = JSON.stringify({ head, runs: Array.from(observedCiRuns.values()) });
  try {
    await appendFile(process.env.GITHUB_OUTPUT, `ci_observations=${serialized}\n`);
  } catch (error) {
    throw new GitHubCiEvidenceError("The CI observation handoff is unavailable.", { cause: error });
  }
}

function ciRunState(run) {
  if (!hasCiRunIdentity(run)) {
    throw new Error("CI returned an invalid run identity.");
  }
  switch (run.status) {
    case "completed":
      return "completed";
    case "queued":
    case "in_progress":
    case "waiting":
    case "requested":
    case "pending":
      return "pending";
    default:
      throw new Error("CI returned an invalid run status.");
  }
}

function assertCiRunIdentity(current, expected) {
  if (
    current.id !== expected.id ||
    current.run_number !== expected.run_number ||
    current.head_sha !== expected.head_sha ||
    current.head_branch !== expected.head_branch ||
    current.path !== expected.path ||
    current.event !== expected.event ||
    current.repository?.id !== expected.repository?.id ||
    (expected.event === "workflow_dispatch" && current.display_title !== expected.display_title)
  ) {
    throw new Error("The CI run identity changed during security review.");
  }
}

function isSkippedPrRun(run) {
  return run.event === "pull_request" && run.status === "completed" && run.conclusion === "skipped";
}

function observeCiRun(run) {
  const previous = run && observedCiRuns.get(run.id);
  const active = Array.from(observedCiRuns.values()).filter((observed) => !observed.skipped);
  if (
    (!run && active.length > 0) ||
    (previous &&
      (run.run_number !== previous.run_number || run.run_attempt < previous.run_attempt)) ||
    (run &&
      !isSkippedPrRun(run) &&
      active.some((observed) => observed.id !== run.id && observed.run_number >= run.run_number))
  ) {
    throw new GitHubCiEvidenceError("CI returned an older or inconsistent run observation.");
  }
  if (run) {
    observedCiRuns.set(run.id, {
      id: run.id,
      run_number: run.run_number,
      run_attempt: run.run_attempt,
      skipped: isSkippedPrRun(run),
    });
  }
}

async function readCiEvidence(request, expectedRun) {
  try {
    const current = await request;
    if (expectedRun) {
      ciRunState(current);
      assertCiRunIdentity(current, expectedRun);
    }
    return current;
  } catch (error) {
    if (error instanceof GitHubRateLimitError || error instanceof ObsoleteReviewError) {
      throw error;
    }
    throw new GitHubCiEvidenceError("The CI run observation is unavailable.", { cause: error });
  }
}

async function ciGatePassedFromChecks(api, root, run) {
  if (!Number.isSafeInteger(run.check_suite_id) || run.check_suite_id <= 0) {
    throw new Error("CI returned an invalid check suite identity.");
  }
  const name = "openclaw/ci-gate";
  const result = await api.request(
    `${root}/check-suites/${run.check_suite_id}/check-runs?check_name=${encodeURIComponent(name)}&filter=all&per_page=100`,
  );
  if (
    !Array.isArray(result.check_runs) ||
    result.check_runs.length !== result.total_count ||
    new Set(result.check_runs.map((check) => check.id)).size !== result.total_count
  ) {
    throw new Error("CI did not return the complete gate check list.");
  }
  const gates = [];
  for (const check of result.check_runs) {
    if (
      !Number.isSafeInteger(check.id) ||
      check.id <= 0 ||
      check.check_suite?.id !== run.check_suite_id ||
      check.head_sha !== run.head_sha ||
      check.name !== name
    ) {
      throw new Error("CI returned an unrelated gate check.");
    }
    const job = await api.request(`${root}/actions/jobs/${check.id}`);
    if (
      job.id !== check.id ||
      job.check_run_url !== `https://api.github.com${root}/check-runs/${check.id}` ||
      job.run_id !== run.id ||
      job.head_sha !== run.head_sha ||
      job.name !== name ||
      !Number.isSafeInteger(job.run_attempt) ||
      job.run_attempt <= 0
    ) {
      throw new Error("CI returned an unrelated gate job.");
    }
    if (job.run_attempt > run.run_attempt) {
      observeCiRun({
        id: job.run_id,
        run_number: run.run_number,
        run_attempt: job.run_attempt,
      });
      throw new GitHubCiEvidenceError("A newer CI attempt was observed in gate evidence.");
    }
    if (job.run_attempt === run.run_attempt) {
      gates.push(job);
    }
  }
  if (
    gates.length === 0 ||
    gates.some((gate) => gate.status !== "completed" || typeof gate.conclusion !== "string")
  ) {
    throw new GitHubCiEvidenceError("The current CI gate has not been fully observed.");
  }
  return gates.length === 1 && gates[0].conclusion === "success";
}

async function ciState(review, includeFloor) {
  const { api, owner, repo, pullRequest } = review;
  loadCiObservations(pullRequest.head.sha);
  const completedRunId = Number(process.env.OPENCLAW_SECURITY_REVIEW_CI_RUN_ID || 0);
  const completedRunNumber = Number(process.env.OPENCLAW_SECURITY_REVIEW_CI_RUN_NUMBER || 0);
  const completedAttempt = Number(process.env.OPENCLAW_SECURITY_REVIEW_CI_RUN_ATTEMPT || 0);
  if (
    !Number.isSafeInteger(completedRunId) ||
    completedRunId < 0 ||
    !Number.isSafeInteger(completedRunNumber) ||
    completedRunNumber < 0 ||
    Boolean(completedRunId) !== Boolean(completedRunNumber) ||
    !Number.isSafeInteger(completedAttempt) ||
    completedAttempt < 0 ||
    Boolean(completedRunId) !== Boolean(completedAttempt)
  ) {
    throw new Error("Invalid completed CI run identity.");
  }
  function assertCompletedRunObserved(observed) {
    if (
      completedRunId &&
      (!observed ||
        (observed.id === completedRunId
          ? observed.run_number !== completedRunNumber ||
            observed.run_attempt < completedAttempt ||
            (observed.run_attempt === completedAttempt && observed.status !== "completed")
          : observed.run_number <= completedRunNumber))
    ) {
      // A successful scheduled pass advances its window; do not strand this completed run.
      throw new GitHubDiffDataError(
        "The completed CI run is missing or stale in the current observation.",
      );
    }
  }
  const root = `/repos/${owner}/${repo}`;
  const runsPath = `${root}/actions/workflows/ci.yml/runs?head_sha=${pullRequest.head.sha}&per_page=100`;
  const discovery = api.request(runsPath).then((response) => {
    if (!Array.isArray(response?.workflow_runs) || response.total_count > 100) {
      throw new Error("Cannot identify the current CI run.");
    }
    // A same-named status alone must never stand in for absent or unfinished CI.
    // Use the latest real CI run, not arbitrary checks posted under its job name.
    const candidates = response.workflow_runs.filter(
      (candidate) =>
        (candidate.event === "pull_request" ||
          (candidate.event === "workflow_dispatch" &&
            candidate.display_title === `CI release gate ${pullRequest.head.sha}`)) &&
        candidate.path === ".github/workflows/ci.yml" &&
        candidate.head_sha === pullRequest.head.sha &&
        candidate.head_branch === pullRequest.head.ref &&
        candidate.repository?.id === pullRequest.base.repo.id,
    );
    // GitHub increments the workflow run number for each new run. Database IDs can arrive out of order.
    for (const candidate of candidates) {
      ciRunState(candidate);
    }
    return candidates;
  });
  const candidates = observedCiRuns.size > 0 ? await readCiEvidence(discovery) : await discovery;
  // Delayed draft events can create wholly skipped PR runs after runnable CI.
  let run;
  for (const candidate of candidates.toSorted(
    (left, right) => right.run_number - left.run_number,
  )) {
    if (candidate.status === "completed" && !isSkippedPrRun(candidate)) {
      run = candidate;
      break;
    }
    // Completion events can precede the run-list projection. Refresh the exact
    // run before waiting; skipped entries can also already have a new attempt.
    const observed = observedCiRuns.get(candidate.id);
    if (
      candidate.status !== "completed" &&
      (!observed || candidate.run_attempt > observed.run_attempt)
    ) {
      observeCiRun(candidate);
    }
    const current = await readCiEvidence(
      api.request(`${root}/actions/runs/${candidate.id}`),
      candidate,
    );
    observeCiRun(current);
    if (!isSkippedPrRun(current)) {
      run = current;
      break;
    }
  }
  const observed = run && observedCiRuns.get(run.id);
  if (observed && run.run_attempt < observed.run_attempt) {
    const current = await readCiEvidence(api.request(`${root}/actions/runs/${run.id}`), run);
    run = current;
  }
  observeCiRun(run);
  assertCompletedRunObserved(run);
  if (!run || run.status !== "completed") {
    return { state: "pending" };
  }
  for (let observation = 0; observation < 2; observation += 1) {
    let passed;
    let checkSuiteId;
    let floorJobs = includeFloor ? undefined : [];
    let floorConclusion = run.conclusion;
    try {
      let gateJobs;
      let attemptRun = run;
      for (;;) {
        const inventory = new ActionsJobInventory();
        const jobs = inventory.jobs;
        for (let perPage = 100, page = 1; ; page += 1) {
          let result;
          try {
            result = await api.request(
              `${root}/actions/runs/${run.id}/attempts/${attemptRun.run_attempt}/jobs?per_page=${perPage}&page=${page}`,
              { retryServerErrors: perPage === 25 },
            );
          } catch (error) {
            if (perPage === 25 || !(error?.status >= 500)) {
              throw error;
            }
            perPage /= 2;
            page = 2 * page - 2;
            continue;
          }
          let complete;
          try {
            complete = inventory.addPage(result);
          } catch (error) {
            throw new GitHubCiEvidenceError("CI returned an invalid job inventory.", {
              cause: error,
            });
          }
          let newerAttempt = attemptRun.run_attempt;
          for (const job of result.jobs) {
            if (
              job?.run_id === run.id &&
              job.head_sha === run.head_sha &&
              Number.isSafeInteger(job.run_attempt) &&
              job.run_attempt > newerAttempt
            ) {
              newerAttempt = job.run_attempt;
            }
          }
          if (newerAttempt > observedCiRuns.get(run.id).run_attempt) {
            observeCiRun({
              id: run.id,
              run_number: run.run_number,
              run_attempt: newerAttempt,
            });
          }
          if (complete) {
            break;
          }
          if (page >= 100) {
            throw new GitHubCiEvidenceError("CI did not return the complete job inventory.");
          }
        }
        if (!actionsJobsMatchAttempt(attemptRun, jobs)) {
          throw new GitHubCiEvidenceError("CI returned inconsistent attempt job evidence.");
        }
        const retain = canRetainOmittedActionsJob(attemptRun, jobs);
        for (const name of ["openclaw/ci-gate", "schema-reader-floor"]) {
          if ((name === "openclaw/ci-gate" ? gateJobs : floorJobs) !== undefined) {
            continue;
          }
          const matching = jobs.filter((job) => job.name === name);
          if (matching.length === 0 && retain) {
            continue;
          }
          if (matching.length === 1 && attemptRun.run_attempt < run.run_attempt) {
            const prefix = `https://api.github.com${root}/check-runs/`;
            const url = matching[0].check_run_url;
            const id =
              typeof url === "string" && url.startsWith(prefix)
                ? Number(url.slice(prefix.length))
                : 0;
            if (!Number.isSafeInteger(id) || id <= 0 || url !== `${prefix}${id}`) {
              throw new GitHubCiEvidenceError("The retained CI job has an invalid check identity.");
            }
            let check;
            try {
              check = await api.request(`${root}/check-runs/${id}`);
            } catch (error) {
              if (error instanceof GitHubRateLimitError || error instanceof ObsoleteReviewError) {
                throw error;
              }
              throw new GitHubCiEvidenceError("The retained CI check could not be verified.", {
                cause: error,
              });
            }
            if (
              check?.id !== id ||
              check.name !== name ||
              check.head_sha !== run.head_sha ||
              check.check_suite?.id !== run.check_suite_id ||
              !verifiedActionsAttempt(check, attemptRun, jobs)
            ) {
              throw new GitHubCiEvidenceError("The retained CI job has unrelated check evidence.");
            }
          }
          if (name === "openclaw/ci-gate") {
            gateJobs = matching;
          } else {
            floorJobs = matching;
            floorConclusion = attemptRun.conclusion;
          }
        }
        if (gateJobs !== undefined && floorJobs !== undefined) {
          passed =
            gateJobs.length === 1 &&
            gateJobs[0].status === "completed" &&
            gateJobs[0].conclusion === "success";
          break;
        }
        const attempt = attemptRun.run_attempt - 1;
        const previous = await api.request(`${root}/actions/runs/${run.id}/attempts/${attempt}`);
        if (!workflowAttemptMatches(previous, run, attempt)) {
          throw new GitHubCiEvidenceError("The retained CI gate has unverified workflow history.");
        }
        attemptRun = previous;
      }
    } catch (error) {
      if (error instanceof SyntaxError || error?.cause instanceof SyntaxError) {
        throw new GitHubCiEvidenceError("CI returned undecodable evidence.", { cause: error });
      }
      if (
        error instanceof GitHubCiEvidenceError ||
        error instanceof GitHubRateLimitError ||
        error instanceof ObsoleteReviewError
      ) {
        throw error;
      }
      try {
        const current = await readCiEvidence(api.request(`${root}/actions/runs/${run.id}`), run);
        observeCiRun(current);
        assertCompletedRunObserved(current);
        if (current.status !== "completed") {
          return { state: "pending" };
        }
        if (current.run_attempt > run.run_attempt) {
          run = current;
          continue;
        }
        run = current;
        passed = await ciGatePassedFromChecks(api, root, run);
        checkSuiteId = run.check_suite_id;
      } catch (fallbackError) {
        if (
          fallbackError instanceof GitHubCiEvidenceError ||
          fallbackError instanceof GitHubRateLimitError ||
          fallbackError instanceof ObsoleteReviewError
        ) {
          throw fallbackError;
        }
        throw new GitHubCiEvidenceError("The CI gate evidence is unavailable or changed.", {
          cause: fallbackError,
        });
      }
    }
    const current = await readCiEvidence(api.request(`${root}/actions/runs/${run.id}`), run);
    observeCiRun(current);
    assertCompletedRunObserved(current);
    if (current.status !== "completed") {
      return { state: "pending" };
    }
    if (current.run_attempt > run.run_attempt) {
      run = current;
      continue;
    }
    if (checkSuiteId !== undefined && current.check_suite_id !== checkSuiteId) {
      throw new GitHubCiEvidenceError("The CI check suite changed during gate discovery.");
    }
    return {
      state: passed ? "success" : "failure",
      conclusion: floorConclusion,
      url: current.html_url,
      floorJobs,
    };
  }
  throw new GitHubCiEvidenceError("CI evidence changed repeatedly during gate discovery.");
}

let recoveryReview;
let currentReview;

async function main() {
  const mode = process.env.OPENCLAW_SECURITY_REVIEW_MODE ?? "enforce";
  if (!["detect", "autoscrub", "enforce", "prepare"].includes(mode)) {
    throw new Error(`Unknown security review mode: ${mode}`);
  }
  const review = await readGuardReview(recoveryReview);
  currentReview = review;
  if (!review) {
    return;
  }
  review.context = securityReviewContracts.combined.context;
  review.guards = [];
  let ciEvidence;
  review.readCi = (includeFloor = false) => (ciEvidence ??= ciState(review, includeFloor));
  await publishGuardStatus(review, "pending", "CI and security review have not completed");
  try {
    if (mode !== "enforce" && mode !== "prepare") {
      await reviewDependencyChanges(review, mode);
      return;
    }
    // Each guard must publish its own notice even when its sibling rejects a PR.
    const errors = [];
    let allowed = true;
    let checksFinished = true;
    for (const guard of [
      reviewDependencyChanges,
      reviewSecuritySensitiveChanges,
      reviewSchemaFloorChanges,
    ]) {
      const guardIndex = review.guards.length;
      try {
        const decision = await guard(review, mode === "prepare" ? "prepare" : "enforce");
        checksFinished &&= decision !== null;
        allowed &&= decision === null || decision;
        if (review.autoscrubPending) {
          return;
        }
      } catch (error) {
        const failedGuard = review.guards[guardIndex];
        if (failedGuard) {
          review.failedGuard = failedGuard;
          await failGuard(failedGuard, error);
        }
        if (
          error instanceof GitHubRateLimitError ||
          ((error instanceof GitHubStatusPublicationError ||
            error instanceof GitHubNoticePublicationError ||
            error instanceof GitHubReadTimeoutError ||
            error instanceof GitHubDiffDataError ||
            error instanceof GitHubCiEvidenceError ||
            error instanceof ObsoleteReviewError) &&
            errors.length === 0)
        ) {
          throw error;
        }
        if (error instanceof GitHubReadTimeoutError && errors.length > 0 && failedGuard) {
          await failGuard(failedGuard, error, { terminal: true });
        }
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new Error(
        errors.map((error) => (error instanceof Error ? error.message : String(error))).join("\n"),
      );
    }
    if (!allowed) {
      await publishGuardStatus(
        review,
        "failure",
        "A maintainer must approve the current PR revision",
      );
      console.log("Security review is awaiting maintainer approval.");
      return;
    }
    const ci = await review.readCi();
    if (ci.state === "pending") {
      await assertGuardUnchanged(review);
      await publishGuardStatus(review, "pending", securityReviewContracts.combined.waiting);
      console.log("Waiting for CI. CI completion will automatically reevaluate security review.");
      return;
    }
    if (ci.state === "failure" || !checksFinished) {
      await publishGuardStatus(review, "failure", securityReviewContracts.combined.failure);
      console.log("The current CI gate did not pass. Review the CI workflow failures.");
      return;
    }
    // Authority can be removed while CI metadata and the other guard are read.
    // Revalidate both decisions immediately before publishing their combined result.
    for (const guard of review.guards) {
      if (guard.requiresApproval && !(await findMaintainerApproval(guard))) {
        await publishGuardStatus(
          guard,
          "pending",
          guard.awaiting ?? "A maintainer must approve the current PR revision",
        );
        await publishGuardStatus(
          review,
          "failure",
          "Maintainer approval changed during security review",
        );
        console.log("Maintainer approval changed during security review.");
        return;
      }
    }
    await assertGuardUnchanged(review);
    await publishGuardStatus(review, "success", securityReviewContracts.combined.success);
  } catch (error) {
    if (error instanceof GitHubDiffDataError || error instanceof GitHubNoticePublicationError) {
      recoveryReview = review;
    }
    if (error instanceof GitHubStatusFailurePublishedError) {
      throw error;
    }
    if (
      error instanceof GitHubCiEvidenceError ||
      error instanceof GitHubRateLimitError ||
      error instanceof GitHubStatusPublicationError ||
      error instanceof GitHubNoticePublicationError ||
      error instanceof GitHubReadTimeoutError ||
      error instanceof ObsoleteReviewError
    ) {
      throw error;
    }
    await publishGuardStatus(
      review,
      "failure",
      "CI or security review failed; see workflow details",
    ).catch(
      /** @param {unknown} publicationError */ (publicationError) => {
        if (
          error instanceof GitHubDiffDataError &&
          (publicationError instanceof GitHubRateLimitError ||
            publicationError instanceof GitHubStatusPublicationError)
        ) {
          // Keep publication timing and the diff's original PR identity together.
          throw publicationError;
        }
        console.error(
          publicationError instanceof Error ? publicationError.message : String(publicationError),
        );
      },
    );
    throw error;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  (async () => {
    let completed = false;
    try {
      await withSecurityReviewRecovery(
        async () => {
          await main();
          if (
            process.env.OPENCLAW_SECURITY_REVIEW_MODE === "prepare" &&
            currentReview &&
            !currentReview.autoscrubPending &&
            process.env.GITHUB_OUTPUT
          ) {
            await appendFile(process.env.GITHUB_OUTPUT, "completed=true\n");
            completed = true;
          }
        },
        {
          checkCurrent: async () => {
            if (currentReview) {
              await assertGuardUnchanged(currentReview, { allowFileCountChange: true });
            }
          },
        },
      );
    } finally {
      if (!completed) {
        await writeCiObservations();
      }
    }
  })().catch(
    /** @param {unknown} error */ async (error) => {
      if (error instanceof ObsoleteReviewError) {
        console.log(error.message);
        return;
      }
      if (
        (error instanceof GitHubReadTimeoutError ||
          error?.cause instanceof GitHubReadTimeoutError) &&
        currentReview
      ) {
        await failGuard(currentReview, error, { terminal: true });
        if (currentReview.failedGuard) {
          await failGuard(currentReview.failedGuard, error, { terminal: true });
        }
      }
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
