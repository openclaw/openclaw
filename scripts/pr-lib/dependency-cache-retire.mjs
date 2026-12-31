import { resolvePackageTimeoutMs } from "../../packages/normalization-core/src/timeout-defaults.ts";
import { planDependencyCacheRetirement, retireDependencyCache } from "./cache-lifetime.mjs";

const actions = new Map([
  [
    "process-references",
    "Wait for the installation's consumers to finish, then review the same sealed plan.",
  ],
  [
    "lease-held",
    "Wait for the existing owner or consumer to finish, then inspect the retained state.",
  ],
  [
    "cache-owner-unavailable",
    "Wait for the native cache owner to finish or reconcile its retained state.",
  ],
  ["filesystem-access-denied", "Obtain the required filesystem access before retrying."],
  ["EACCES", "Obtain the required filesystem access before retrying."],
  ["EPERM", "Obtain the required filesystem access before retrying."],
  ["process-census-unavailable", "Obtain complete native process visibility before retrying."],
  ["operation-timeout", "Review the retained state and timeout setting before retrying."],
  ["installation-removal-denied", "Restore the required directory access before retrying."],
  ["installation-access-unavailable", "Use a host with effective-access checks before retrying."],
  ["installation-special-file", "Review the special filesystem entry before retrying."],
  ["installation-contains-mount", "Resolve the mount boundary before retrying."],
  ["installation-crosses-volume", "Resolve the volume boundary before retrying."],
  ["installation-depth-limit", "Review the installation's unsupported directory depth."],
  ["installation-recursion-capacity", "Use a host with sufficient recursion capacity."],
  [
    "installation-descriptor-capacity",
    "Make sufficient file descriptors available before retrying.",
  ],
  [
    "descriptor-relative-removal-unavailable",
    "Use a host with descriptor-relative removal support.",
  ],
  ["changed-directory", "The preimage changed. Retain both paths and reconcile their identities."],
  ["preimage-changed", "The preimage changed. Retain both paths and reconcile their identities."],
  [
    "state-changed",
    "The installation is held, unsettled or in transition. Retain it for reconciliation.",
  ],
  ["plan-seal-differs", "The plan seal differs. Review the original plan and its SHA-256."],
  ["invalid-timeout", "Supply a positive integer timeout in milliseconds."],
  [
    "invalid-arguments",
    "Use --dry-run --key, or a plan with --plan-sha256 and --confirmed-no-running-tools.",
  ],
  ["retirement-incomplete", "Inspect the stage path and ledger before retrying."],
  ["ledger-close-failed", "Reconcile ledger closure before another operation."],
  ["owner-release-failed", "Inspect native owner-lock release progress before another operation."],
  ["owner-close-failed", "Confirm native owner-descriptor closure before another operation."],
  [
    "inspection-unavailable",
    "Retain the installation and obtain a qualified inspection before retrying.",
  ],
]);
const phases = new Set(["before", "files", "after", "capture", "census", "installation"]);
const categories = new Set([
  "budget",
  "capture-budget",
  "capture-diagnostic",
  "capture-encoding",
  "capture-exit",
  "capture-reap-timeout",
  "capture-timeout",
  "capture-unavailable",
  "worker-unavailable",
  "denied",
  "changed",
  "unavailable",
  "filesystem-unsupported",
  "identity-abi",
  "identity-denied",
  "identity-invalid-birth",
  "identity-mismatch",
  "identity-nonlive",
  "identity-short-read",
  "identity-unavailable",
  "incarnation-changed",
  "incomplete",
  "malformed",
  "membership-changed",
  "mount-changed",
  "mount-hidden",
  "mount-incomplete",
  "mount-input",
  "mount-malformed",
  "mount-policy",
  "mount-stacked",
  "object-changed",
  "pid-namespace-changed",
  "pid-namespace-mismatch",
  "pid-namespace-unavailable",
  "unobservable",
  "unresolved",
]);

try {
  const args = process.argv.slice(2);
  const timeoutMs = resolvePackageTimeoutMs("pr.dependency-cache-retire", 55_000);
  let result;
  if (args.length === 3 && args[0] === "--dry-run" && args[1] === "--key") {
    result = planDependencyCacheRetirement(args[2], timeoutMs);
  } else if (
    args.length === 4 &&
    args[1] === "--plan-sha256" &&
    args[3] === "--confirmed-no-running-tools"
  ) {
    result = retireDependencyCache(args[0], args[2], timeoutMs);
  } else {
    throw Object.assign(new Error("Invalid retirement arguments"), {
      retirement: { reason: "invalid-arguments" },
    });
  }
  process.stdout.write(JSON.stringify(result) + "\n");
} catch (error) {
  const typedReason = error.retirement?.reason ?? error.code;
  const reason = actions.has(typedReason) ? typedReason : "inspection-unavailable";
  const census = error.retirement?.census;
  const diagnostic =
    phases.has(census?.phase) && categories.has(census?.category)
      ? " (" + census.phase + "/" + census.category + ")"
      : "";
  const state = error.retirement;
  const reconciliation =
    state?.committed === true
      ? " The ledger commit completed." +
        (state.stage === "removed"
          ? " Stage removal was verified before cleanup failed."
          : " Inspect the stage path and retain any remaining files with the same sealed plan.")
      : state?.committed === "unknown"
        ? " Ledger commit status is unconfirmed. Retain the plan and reconcile ledger and paths."
        : " Retain the installation and plan.";
  const worker = state?.workerUncertain
    ? " Worker completion is unconfirmed. Preserve its custody evidence for native reconciliation."
    : "";
  const custody =
    {
      complete: " Own lock release completed.",
      partial: " Own lock release was partial. Reconcile the remaining native owner state.",
      unknown: " Own lock release is unconfirmed.",
      "not-attempted": " Own lock release was not attempted.",
    }[state?.ownerRelease] ?? "";
  const descriptor =
    state?.mutexClosed === true
      ? " Own lock descriptor closure completed."
      : state?.mutexClosed === false
        ? " Own lock descriptor closure is unconfirmed."
        : "";
  console.error(
    "[pr] Retirement refused: " +
      reason +
      diagnostic +
      ". " +
      actions.get(reason) +
      reconciliation +
      worker +
      custody +
      descriptor,
  );
  console.error("[pr] FAILED (exit 1)");
  process.exitCode = 1;
}
