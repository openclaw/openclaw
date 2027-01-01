const TERMINAL_ACTIONS_CONCLUSIONS = new Set([
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "success",
  "timed_out",
]);

export function actionsJobsMatchAttempt(run, jobs) {
  return (
    Array.isArray(jobs) &&
    jobs.every(
      (job) =>
        job?.run_id === run.id &&
        job.head_sha === run.head_sha &&
        (job.run_attempt === undefined || job.run_attempt === run.run_attempt),
    )
  );
}

export function canRetainOmittedActionsJob(run, jobs) {
  return (
    run.status === "completed" &&
    TERMINAL_ACTIONS_CONCLUSIONS.has(run.conclusion) &&
    run.run_attempt > 1 &&
    actionsJobsMatchAttempt(run, jobs) &&
    jobs.length > 0 &&
    jobs.every(
      (job) =>
        typeof job.name === "string" &&
        job.name &&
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
    actionsJobsMatchAttempt(run, jobs) &&
    Number.isSafeInteger(check.id) &&
    check.id > 0 &&
    matching?.length === 1 &&
    Boolean(check.url) &&
    job.check_run_url === check.url &&
    job.status === check.status &&
    job.conclusion === check.conclusion
  );
}

export class ActionsJobInventory {
  jobs = [];
  ids = new Set();
  total;

  addPage(data) {
    if (
      !Array.isArray(data?.jobs) ||
      !Number.isSafeInteger(data.total_count) ||
      data.total_count < 0 ||
      (this.total !== undefined && this.total !== data.total_count)
    ) {
      throw new Error("CI returned an inconsistent job inventory.");
    }
    this.total = data.total_count;
    for (const job of data.jobs) {
      if (!Number.isSafeInteger(job?.id) || job.id <= 0 || this.ids.has(job.id)) {
        throw new Error("CI returned an invalid or repeated job identity.");
      }
      this.ids.add(job.id);
    }
    this.jobs.push(...data.jobs);
    if (
      this.jobs.length > this.total ||
      (data.jobs.length === 0 && this.jobs.length !== this.total)
    ) {
      throw new Error("CI did not return the complete job inventory.");
    }
    return this.jobs.length === this.total;
  }
}
