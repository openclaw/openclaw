// Closed producer conditions; captured before long stack traces evict the cause.
export const UPDATE_CANDIDATE_STARTUP_FAILURES = [
  [/\bInvalid config at |\bOpenClaw config is invalid\b/u, "Invalid configuration field"],
  [
    /\bOpenClaw state database schema migration required\b|\bgateway requires (?:state migration|offline media migration|state database schema migration|cron run history migration)\b|\bOpenClaw agent database .+; run openclaw doctor --fix to migrate persisted media before using it\./u,
    "schema migration required",
  ],
  [
    /\bGateway refused startup because \d+ OpenClaw database schema\(s\) are newer than this build\./u,
    "database schema newer than candidate",
  ],
  [
    /\bplugin load failed: ([^:\r\n]+):|\[plugins\] (.+) failed during (?:validation|load|register) from /u,
    "plugin load failed",
  ],
  [/\bEADDRINUSE\b|\banother gateway instance is already listening on /u, "port in use"],
  [
    /\bwas compiled against a different Node\.js version using\b|\bModule did not self-register\b|\bGLIBC_\d+(?:\.\d+)+['"] not found\b/u,
    "native module ABI mismatch",
  ],
  [/\bCannot find (?:module|package) ['"][^\r\n]+\.node['"]/u, "native module missing"],
  [
    /FATAL ERROR: (?:Reached heap limit|Ineffective mark-compacts near heap limit) Allocation failed - JavaScript heap out of memory/u,
    "startup ran out of memory",
  ],
] as const;

// Public descriptions contain only platform facts: registry responses and local paths stay local.
export const UPDATE_PREFLIGHT_DETAILS = {
  get "gateway-stop-unverified"() {
    const manager =
      process.platform === "linux"
        ? "its systemd user/system unit"
        : process.platform === "darwin"
          ? "launchd"
          : process.platform === "win32"
            ? "Task Scheduler"
            : "its service manager";
    return `Gateway service inspection is unavailable; package replacement cannot proceed safely. Stop the Gateway through ${manager}, its original terminal, or openclaw gateway stop, then rerun openclaw update. Run openclaw gateway status --deep --json to inspect the service failure. No package replacement was attempted.`;
  },
  "windows-task-elevation-required":
    "Windows Task Scheduler requires elevated access for this Gateway task. Rerun openclaw update from an elevated terminal (Run as administrator).",
  "windows-task-inspection-timeout":
    "Windows Task Scheduler task lookup/elevation check timed out before update staging. Check Task Scheduler, then retry openclaw update from an elevated terminal (Run as administrator).",
  "handoff-permission-denied":
    "Update handoff permission was denied. Run openclaw gateway status --deep and check access to the installation and state directory as the service owner.",
  "handoff-runtime-unavailable":
    "The update helper runtime or a required file is unavailable. Run openclaw doctor and check the Gateway service's Node executable before retrying.",
  "handoff-helper-start-failed":
    "The update helper could not be spawned. Check available process and memory resources, then retry openclaw update from an external terminal.",
  "handoff-service-refused":
    "Native service inspection or management refused the handoff. Run openclaw gateway status --deep and repair the service through its installation owner.",
  "handoff-ownership-refused":
    "Update handoff ownership could not be verified. Run openclaw update status and retry through the current Gateway owner after any active update finishes.",
  "handoff-payload-failed":
    "The update handoff payload or control channel could not be written or read. Check state-directory access and free disk space, then retry openclaw update.",
  "handoff-timeout":
    "The update helper did not acknowledge the handoff before its deadline. Run openclaw update status and openclaw gateway status --deep before retrying.",
  "handoff-helper-exited":
    "The update helper exited before acknowledging the handoff. Check the helper startup diagnostics in this update report, correct the reported problem, then retry the update. The Gateway kept serving.",
  "handoff-preparation-failed":
    "The update handoff could not be prepared. Run openclaw triage or retry openclaw update from an external terminal to diagnose the recorded failure.",
  "npm-EACCES":
    "Check the npm global prefix and run the update as its owning account: https://docs.openclaw.ai/cli/update.",
  "npm-ENOSPC": "Free disk space on the npm prefix and cache volumes, then retry the update.",
  "npm-ETARGET":
    "Run npm cache verify, check the configured npm registry/mirror, and run npm view <spec> version before retrying the update.",
  "installation-unclassified":
    "Installation ownership could not be determined. Run openclaw gateway status --deep and npm root -g; retry openclaw update from the owning installation or reinstall using the original method.",
  "target-registry-dist-tag":
    "The registry dist-tag did not resolve to a release. Check npm config get registry, then retry openclaw update --tag <published-version>.",
  "target-registry-metadata":
    "The registry package metadata could not be read. Check npm config get registry and registry connectivity, then retry openclaw update --tag <published-version>.",
  "target-version-resolution":
    "The target version is missing, invalid, or differs from the requested release. Verify the published version, then retry openclaw update --tag <published-version>.",
  "target-schema-metadata":
    "The target does not declare valid database schema support. Use a compatible artifact or retry openclaw update --tag <published-version> before initializing this profile.",
  "target-git-metadata":
    "The Git target manifest or revision could not be inspected. Check Git remote access and the selected ref, then retry openclaw update; a dry-run does not fetch missing objects.",
  "target-git-cache-stale":
    "The selected Git target is not fully available in the local checkout. A dry-run leaves local refs and objects unchanged, so the target remains unresolved. A real openclaw update will fetch and validate the selected target.",
  "inside-gateway-process-tree":
    "The update is running inside the Gateway process tree. Use the Gateway update action for a managed handoff, or run openclaw update from a terminal outside the Gateway process tree.",
  "inside-gateway-service":
    "The update is running inside the Gateway's native service membership. Stopping the service would terminate this command. Run openclaw update from an independent terminal outside the service, or use the Gateway update action for a managed handoff.",
  "service-membership-unverified":
    "Native Gateway service membership could not be verified. From an interactive external shell not started by the service, run openclaw gateway stop && openclaw update --yes && openclaw gateway start. If the update fails, follow its recovery guidance before starting the Gateway. No service teardown was attempted. With native helper support (systemd-run on Linux), use openclaw gateway call update.run --params '{}' for a managed handoff.",
  "service-ancestry-unverified":
    "Process ancestry could not be fully inspected. Use the Gateway update action for a managed handoff, or retry from an independent terminal without inherited service markers.",
  "inside-triage-process-tree":
    "This maintenance command cannot stop the Gateway from inside its automatic triage process tree: stopping the service would cancel this repair. Use read-only diagnosis or safe offline artifact repair followed by an atomic `openclaw gateway restart`, or run stop-requiring maintenance from a shell outside automatic triage. Report this blocker if repair cannot proceed safely.",
  "foreground-handoff-unverified":
    "The foreground Gateway update handoff could not be verified. Retry through the Gateway update action or from a terminal outside its process tree.",
  "service-not-offline":
    "Another Gateway service uses this installation and is not verified offline. Stop it through its service owner before updating the foreground Gateway.",
  "service-definition-not-writable":
    "The Gateway cannot be rebound to this installation without a writable service definition. Have the service owner repair its definition, then retry openclaw update.",
  "service-context-changed":
    "The managed Gateway service changed before database admission. Retry openclaw update so its package root and state are inspected together.",
  "service-ownership-changed":
    "Gateway service ownership changed after admission. Run openclaw gateway status --deep to inspect its current owner, then retry openclaw update.",
  "service-definition-changed":
    "The Gateway service definition changed after admission. Retry openclaw update against its current configuration.",
  "service-mutation-refused":
    "Gateway service management is unavailable for this supervisor or installation identity. Run openclaw gateway status --deep and retry through the service owner's update workflow.",
  "service-process-changed":
    "The Gateway process changed during maintenance drain. Run openclaw gateway status --deep to inspect its current service, then retry openclaw update.",
  "shared-installation-gateway-running":
    "Another running Gateway service, such as a second profile's, uses this installation. Stop it (openclaw --profile <name> gateway stop --force), retry the update, then start it again.",
  "task-ownership-unverified":
    "Scheduled Task ownership could not be verified. Inspect the task's autostart state through its service owner, then retry openclaw update.",
  // Fixed public sentences for causes whose own messages carry paths, owners or plugin IDs.
  "backup-sqlite-probe-timeout":
    "Checking backup files for SQLite headers timed out (ETIMEDOUT) before the update. Preserve a verified backup and follow the manual package-manager update: https://docs.openclaw.ai/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun",
  "backup-sqlite-probe-failed":
    "Backup files could not be checked for SQLite headers before the update. Check read access to the state directory and close programs using it, then retry.",
  "plugin-migration-obligations-changed":
    "Plugin migration obligations changed while Doctor was repairing; retained inputs stay protected. Run openclaw doctor --fix after the other repair finishes.",
  "update-executor-owned":
    "Another update executor owns this installation. Run openclaw update status; if no update is running, run openclaw update repair.",
} as const;

export const UPDATE_HANDOFF_BEFORE_TRANSFER_DETAIL =
  "Gateway kept serving; handoff failed before ownership transfer";

export function updatePreflightDetailMessage(code: string): string | undefined {
  return Object.entries(UPDATE_PREFLIGHT_DETAILS).find(([key]) => key === code)?.[1];
}

export function updateRepairRefusalNextAction(
  code: string | null | undefined,
  formatCommand: (command: string) => string = (command) => command,
): string | undefined {
  switch (code) {
    case "inside-gateway-process-tree":
    case "inside-gateway-service":
    case "service-membership-unverified":
    case "service-ancestry-unverified":
      return `Run \`${formatCommand("openclaw update repair")}\` from a terminal outside the Gateway process tree. Do not run this repair through the Gateway's exec tool.`;
    case "inside-triage-process-tree":
      return `Run \`${formatCommand("openclaw update repair")}\` from a terminal outside automatic triage and the Gateway process tree. Do not stop the Gateway from its fixing subtree.`;
    default:
      return undefined;
  }
}

export function createUpdatePreflightFailure(
  code: keyof typeof UPDATE_PREFLIGHT_DETAILS,
  detail?: string,
  check = code === "installation-unclassified"
    ? "installation-inspection"
    : "target-metadata-preflight",
) {
  const message = UPDATE_PREFLIGHT_DETAILS[code];
  return {
    message: detail ? `${message}\n${detail}` : message,
    failureFacts: [
      {
        check,
        code,
        message,
      },
    ],
  };
}
