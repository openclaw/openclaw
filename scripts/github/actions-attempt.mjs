const TERMINAL_ACTIONS_CONCLUSIONS = new Set([
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "success",
  "timed_out",
]);

export function canRetainOmittedActionsJob(run, jobs) {
  return (
    run.status === "completed" &&
    TERMINAL_ACTIONS_CONCLUSIONS.has(run.conclusion) &&
    run.run_attempt > 1 &&
    jobs.length > 0 &&
    jobs.every(
      (job) =>
        typeof job.name === "string" &&
        job.name &&
        job.run_id === run.id &&
        job.head_sha === run.head_sha &&
        (job.run_attempt === undefined || job.run_attempt === run.run_attempt) &&
        job.status === "completed" &&
        TERMINAL_ACTIONS_CONCLUSIONS.has(job.conclusion),
    )
  );
}

export function workflowAttemptMatches(data, run, attempt) {
  return Boolean(
    data &&
    data.run_attempt === attempt &&
    ["id", "head_sha", "check_suite_id", "workflow_id", "run_number", "event"].every(
      (field) => data[field] === run[field],
    ) &&
    data.status === "completed" &&
    TERMINAL_ACTIONS_CONCLUSIONS.has(data.conclusion),
  );
}

export function verifiedActionsAttempt(check, run, jobs) {
  const matching = jobs?.filter((job) => job.name === check.name);
  const job = matching?.[0];
  return (
    Number.isSafeInteger(run?.id) &&
    run.id > 0 &&
    Number.isSafeInteger(run.run_attempt) &&
    run.run_attempt > 0 &&
    Number.isSafeInteger(check.id) &&
    check.id > 0 &&
    matching?.length === 1 &&
    Boolean(check.url) &&
    job.check_run_url === check.url &&
    job.run_id === run.id &&
    (job.run_attempt === undefined || job.run_attempt === run.run_attempt) &&
    job.head_sha === run.head_sha &&
    job.status === check.status &&
    job.conclusion === check.conclusion
  );
}
