#!/usr/bin/env node

import { appendFile } from "node:fs/promises";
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
  GitHubDiffDataError,
  GitHubNoticePublicationError,
  GitHubRateLimitError,
  GitHubReadTimeoutError,
  GitHubStatusFailurePublishedError,
  GitHubStatusPublicationError,
  publishGuardStatus,
  withSecurityReviewRecovery,
} from "./guard-shared.mjs";
import { securityReviewRollout } from "./security-review-rollout.mjs";
import { reviewSecuritySensitiveChanges } from "./security-sensitive-guard.mjs";

function ciRunState(run) {
  if (
    !Number.isSafeInteger(run.id) ||
    run.id <= 0 ||
    !Number.isSafeInteger(run.run_attempt) ||
    run.run_attempt <= 0
  ) {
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

async function ciState(review) {
  const { api, owner, repo, pullRequest } = review;
  const completedRunId = Number(process.env.OPENCLAW_SECURITY_REVIEW_CI_RUN_ID || 0);
  const completedAttempt = Number(process.env.OPENCLAW_SECURITY_REVIEW_CI_RUN_ATTEMPT || 0);
  if (
    !Number.isSafeInteger(completedRunId) ||
    completedRunId < 0 ||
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
        observed.id < completedRunId ||
        (observed.id === completedRunId &&
          (observed.run_attempt < completedAttempt ||
            (observed.run_attempt === completedAttempt && observed.status !== "completed"))))
    ) {
      // A successful scheduled pass advances its window; do not strand this completed run.
      throw new GitHubDiffDataError(
        "The completed CI run is missing or stale in the current observation.",
      );
    }
  }
  const root = `/repos/${owner}/${repo}/actions`;
  async function readRun(id) {
    try {
      return await api.request(`${root}/runs/${id}`);
    } catch (error) {
      if (id === completedRunId && error?.status === 404) {
        throw new GitHubDiffDataError("The completed CI run is missing from its exact endpoint.");
      }
      throw error;
    }
  }
  const response = await api.request(
    `${root}/workflows/ci.yml/runs?head_sha=${pullRequest.head.sha}&per_page=100`,
  );
  if (!Array.isArray(response.workflow_runs) || response.total_count > 100) {
    throw new Error("Cannot identify the current CI run.");
  }
  // A same-named status alone must never stand in for absent or unfinished CI.
  // Use the latest real CI run, not arbitrary checks posted under its job name.
  const matchesPullRequest = (candidate) =>
    (candidate.event === "pull_request" ||
      (candidate.event === "workflow_dispatch" &&
        candidate.display_title === `CI release gate ${pullRequest.head.sha}`)) &&
    candidate.path === ".github/workflows/ci.yml" &&
    candidate.head_sha === pullRequest.head.sha &&
    candidate.head_branch === pullRequest.head.ref &&
    candidate.repository?.id === pullRequest.base.repo.id;
  const candidates = response.workflow_runs.filter(matchesPullRequest);
  // Invalid IDs make latest-run ordering untrustworthy, even if an older run passed.
  for (const candidate of candidates) {
    ciRunState(candidate);
  }
  // Delayed draft events can create wholly skipped PR runs after runnable CI.
  let run;
  for (const candidate of candidates.toSorted((left, right) => right.id - left.id)) {
    if (
      candidate.status === "completed" &&
      (candidate.event !== "pull_request" || candidate.conclusion !== "skipped")
    ) {
      run = candidate;
      break;
    }
    // Completion events can precede the run-list projection. Refresh the exact
    // run before waiting; skipped entries can also already have a new attempt.
    const current = await readRun(candidate.id);
    const currentState = ciRunState(current);
    assertCiRunIdentity(current, candidate);
    if (
      current.event !== "pull_request" ||
      currentState !== "completed" ||
      current.conclusion !== "skipped"
    ) {
      run = current;
      break;
    }
  }
  if (completedRunId && (!run || run.id < completedRunId)) {
    // Listings can omit a completed run even when its exact endpoint is current.
    // Reconcile only after selecting listed CI so newer runs retain precedence.
    const completed = await readRun(completedRunId);
    const workflow = await api.request(`${root}/workflows/ci.yml`);
    ciRunState(completed);
    if (
      completed.id !== completedRunId ||
      !matchesPullRequest(completed) ||
      completed.head_repository?.id !== pullRequest.head.repo.id ||
      !Number.isSafeInteger(workflow.id) ||
      workflow.id <= 0 ||
      completed.workflow_id !== workflow.id ||
      workflow.path !== ".github/workflows/ci.yml"
    ) {
      throw new Error("The completed CI run does not match the pull request's CI workflow.");
    }
    assertCompletedRunObserved(completed);
    if (completed.event === "pull_request" && completed.conclusion === "skipped") {
      throw new GitHubDiffDataError("The completed CI run was skipped.");
    }
    // The exact run can fill its own omitted row, but cannot explain other gaps.
    const observedIds = new Set(response.workflow_runs.map((candidate) => candidate.id));
    observedIds.add(completed.id);
    if (observedIds.size < response.total_count) {
      throw new GitHubDiffDataError("The CI run list remains incomplete after reconciliation.");
    }
    run = completed;
  }
  assertCompletedRunObserved(run);
  if (!run || run.status !== "completed") {
    return "pending";
  }
  const jobs = [];
  // GitHub can persistently fail a large job page while smaller pages of the same
  // range succeed. Larger sizes skip server-error retries, which would spend the
  // request deadline, and request that range again at half size. The smallest
  // size keeps the normal retry and recovery path.
  for (let perPage = 100, page = 1; ; page += 1) {
    let result;
    try {
      result = await api.request(
        `${root}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=${perPage}&page=${page}`,
        { retryServerErrors: perPage === 25 },
      );
    } catch (error) {
      if (perPage === 25 || !(error?.status >= 500)) {
        throw error;
      }
      perPage /= 2;
      // Page `page` starts at the same offset as page `2 * page - 1` at half size.
      page = 2 * page - 2;
      continue;
    }
    if (!Array.isArray(result.jobs) || !Number.isSafeInteger(result.total_count)) {
      throw new Error("CI returned an invalid job list.");
    }
    jobs.push(...result.jobs);
    if (jobs.length >= result.total_count) {
      break;
    }
    if (result.jobs.length === 0 || page >= 100) {
      throw new Error("CI did not return the complete job list.");
    }
  }
  const current = await readRun(run.id);
  const currentState = ciRunState(current);
  assertCiRunIdentity(current, run);
  assertCompletedRunObserved(current);
  if (currentState === "pending") {
    return "pending";
  }
  if (current.run_attempt !== run.run_attempt) {
    throw new Error("The completed CI attempt changed during security review; rerun this review.");
  }
  const gates = jobs.filter((job) => job.name === "openclaw/ci-gate");
  return gates.length === 1 && gates[0].status === "completed" && gates[0].conclusion === "success"
    ? "success"
    : "failure";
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
  await publishGuardStatus(review, "pending", "CI and security review have not completed");
  try {
    review.rollout = await securityReviewRollout(review);
    if (review.rollout.mode === "enforced") {
      if (mode !== "enforce" && mode !== "prepare") {
        await reviewDependencyChanges(review, mode);
        return;
      }
      // Each guard must publish its own notice even when its sibling rejects a PR.
      const errors = [];
      let allowed = true;
      for (const guard of [reviewDependencyChanges, reviewSecuritySensitiveChanges]) {
        const guardIndex = review.guards.length;
        try {
          if (!(await guard(review, mode === "prepare" ? "prepare" : "enforce"))) {
            allowed = false;
          }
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
          errors
            .map((error) => (error instanceof Error ? error.message : String(error)))
            .join("\n"),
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
    } else {
      const summary = `Security review: ${review.rollout.mode}; standalone review statuses are not published.`;
      if (process.env.GITHUB_STEP_SUMMARY) {
        await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
      } else {
        console.log(summary);
      }
      if (mode !== "enforce" && mode !== "prepare") {
        return;
      }
    }
    const ci = await ciState(review);
    if (ci === "pending") {
      await assertGuardUnchanged(review);
      await publishGuardStatus(review, "pending", securityReviewContracts.combined.waiting);
      console.log("Waiting for CI. CI completion will automatically reevaluate security review.");
      return;
    }
    if (ci === "failure") {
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
          "A maintainer must approve the current PR revision",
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
  withSecurityReviewRecovery(
    async () => {
      await main();
      if (
        process.env.OPENCLAW_SECURITY_REVIEW_MODE === "prepare" &&
        currentReview &&
        !currentReview.autoscrubPending &&
        process.env.GITHUB_OUTPUT
      ) {
        await appendFile(process.env.GITHUB_OUTPUT, "completed=true\n");
      }
    },
    {
      checkCurrent: async () => {
        if (currentReview) {
          await assertGuardUnchanged(currentReview, { allowFileCountChange: true });
        }
      },
    },
  ).catch(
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
