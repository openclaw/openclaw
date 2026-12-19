export const CRON_SELF_SCOPE_ALWAYS_ALLOWED: readonly string[] = ["status", "list"];
export const CRON_SELF_SCOPE_INVOCATION_ACTIONS: readonly string[] = [
  "next_check",
  "scratch_get",
  "scratch_set",
  "record_result",
];
export const CRON_SELF_SCOPE_OWN_JOB_ACTIONS: readonly string[] = ["get", "remove", "runs"];

const CRON_SELF_SCOPE_ERROR_BASE = "Automations tool is restricted to the current automation.";

export function formatCronSelfScopeError(
  nextCheckEnabled: boolean,
  activeRun: boolean,
): string {
  const invocationActions = !activeRun
    ? []
    : nextCheckEnabled
      ? CRON_SELF_SCOPE_INVOCATION_ACTIONS
      : CRON_SELF_SCOPE_INVOCATION_ACTIONS.filter((action) => action !== "next_check");
  const allowed = [
    ...CRON_SELF_SCOPE_ALWAYS_ALLOWED,
    ...invocationActions,
    ...CRON_SELF_SCOPE_OWN_JOB_ACTIONS,
  ].join(", ");
  const ownJobOnly = CRON_SELF_SCOPE_OWN_JOB_ACTIONS.join(", ");
  const nextCheckNote =
    activeRun && !nextCheckEnabled
      ? " next_check requires pacing or a one-shot session continuation, so it is not available to this run."
      : "";
  return `${CRON_SELF_SCOPE_ERROR_BASE} Allowed actions: ${allowed} (${ownJobOnly} only for this run's own job).${nextCheckNote}`;
}
