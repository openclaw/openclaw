// Authoritative action lists for an automation run confined to its own job.
// The scope guard and its refusal text both read from here, so the message can
// never drift away from what the guard actually permits. Kept free of imports
// so the message can be exercised directly without the tool's runtime deps.
export const CRON_SELF_SCOPE_ALWAYS_ALLOWED: readonly string[] = ["status", "list"];
export const CRON_SELF_SCOPE_INVOCATION_ACTIONS: readonly string[] = [
  "next_check",
  "scratch_get",
  "scratch_set",
  "record_result",
];
export const CRON_SELF_SCOPE_OWN_JOB_ACTIONS: readonly string[] = ["get", "remove", "runs"];

const CRON_SELF_SCOPE_ERROR_BASE = "Automations tool is restricted to the current automation.";

// Name the still-allowed actions so a model does not stop at the refusal or
// guess the action name (e.g. next_check for "check again later").
export function formatCronSelfScopeError(): string {
  const allowed = [
    ...CRON_SELF_SCOPE_ALWAYS_ALLOWED,
    ...CRON_SELF_SCOPE_INVOCATION_ACTIONS,
    ...CRON_SELF_SCOPE_OWN_JOB_ACTIONS,
  ].join(", ");
  const ownJobOnly = CRON_SELF_SCOPE_OWN_JOB_ACTIONS.join(", ");
  return `${CRON_SELF_SCOPE_ERROR_BASE} Allowed actions: ${allowed} (${ownJobOnly} only for this run's own job).`;
}
