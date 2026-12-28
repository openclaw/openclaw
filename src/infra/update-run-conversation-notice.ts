import { LAUNCHER_NODE_RECOVERY, LAUNCHER_NODE_UNAVAILABLE } from "../shared/update-outcome.js";
import { normalizeUpdateChannel } from "./update-channels.js";
import {
  FAILED_PHASE_DESCRIPTIONS,
  lastFailedReportStep,
  renderUpdateRunSummary,
  SKIPPED_UPDATE_RUN_HEADLINES,
  UNKNOWN_FAILED_PHASE,
  UPDATE_RUN_DETAILS,
  UPDATE_RUN_HEADLINES,
  updateFailureReportSteps,
  updateRunFailureObservation,
  type NoticeRun,
} from "./update-run-notice.js";
import {
  isAcknowledgedAbandonedUpdateRun,
  isUpdateRepairRun,
  type UpdateRunRecord,
} from "./update-run-record.js";

export type UpdateRunNoticeKind = "ack" | "parking" | "activating" | "verifying" | "finished";
const CONVERSATION_FAILED = "OpenClaw couldn’t finish the update.";
const CONVERSATION_REPAIR_FAILED = "OpenClaw couldn’t finish the repair.";
const CONVERSATION_ROLLBACK = "The update failed. OpenClaw returned to the previous version.";
const CONVERSATION_ABANDONED = "OpenClaw marked an earlier interrupted update as handled.";
const CONVERSATION_BUSY = "An earlier update is still blocking this request.";
const CONVERSATION_NOT_STARTED = "The update didn’t start automatically.";
const RELATIVE_UPDATES_LABEL = "Check Settings → Updates in the Control UI";
const CHECK_UPDATES = " Check Settings → Updates in the OpenClaw app.";
const CHECK_WITH_OPERATOR = " Ask the Gateway operator to check its update status.";
const CONVERSATION_NOT_UPDATED = "OpenClaw wasn’t updated.";
const CONVERSATION_PLUGIN_FAILURE = ", but plugin maintenance didn’t finish.";
const CONVERSATION_PARTIAL = ", but some update work didn’t finish.";
const VERSION_TOKEN = "[a-zA-Z0-9][a-zA-Z0-9.+-]{0,127}";
const DISPLAY_VERSION = new RegExp(`^${VERSION_TOKEN}$`, "u");

export function renderUpdateAdmissionRefusal(reason: unknown): string | undefined {
  switch (reason) {
    case "host-owned-install":
      return "The update didn’t start. Update OpenClaw through the app or deployment that manages this installation.";
    case "immutable-native-updater-required":
      return "The update didn’t start. Ask the installation owner to run `openclaw update` as root on the Gateway host, outside the Gateway service. Without explicitly enabled activation, the command prepares the release but doesn’t switch versions.";
    default:
      return undefined;
  }
}

// A confirmed refusal has no update report to open. Use only the structured reason.
export function renderUpdateRequestRefusal(reason: string): string {
  switch (reason) {
    case "external-supervisor-update-required":
      return "The update didn’t start. Use the service that manages this Gateway to update OpenClaw and restart the Gateway.";
    case LAUNCHER_NODE_UNAVAILABLE:
      return LAUNCHER_NODE_RECOVERY;
    case "restart-unavailable":
      return "The Gateway can’t restart itself. Ask its operator to stop it, run `openclaw update` on the Gateway host, and start it again.";
    case "container-image-install":
      return "This Gateway runs in a container. Update its image and redeploy it with the same state and configuration mounts.";
    case "unmanaged-package-install":
      return "OpenClaw wasn’t updated. Use the installation’s original install method to update it.";
    case "package-update-requires-cli":
      return "The update didn’t start from chat. Run `openclaw update` through this installation’s package-manager launcher on the Gateway host.";
    case "owner_required":
      return "Only the OpenClaw owner can start an update from chat. Ask the owner to update OpenClaw.";
    case "restart-disabled":
      return "Updates from chat are disabled. Ask the Gateway operator to update OpenClaw.";
    case "update-target-campaign-mismatch":
      return "A scheduled update targets a different commit. Ask the Gateway operator to check the update target.";
    case "update-campaign-applying":
      return "A scheduled update is already being applied. Wait for that update to finish.";
    default:
      return "The update didn’t start. Ask the Gateway operator why the request was refused.";
  }
}

const CONVERSATION_SKIPPED = new Map<string, string>([
  ["already-current", "OpenClaw is already up to date."],
  ["still-starting", "OpenClaw is installed and still starting."],
  [
    "gateway-readiness-unverified",
    "OpenClaw is installed, but Gateway readiness hasn’t been confirmed.",
  ],
  ["managed-service-handoff-already-running", CONVERSATION_BUSY],
  ["managed-service-handoff-unavailable", CONVERSATION_NOT_STARTED],
  ["update-campaign-applying", "A scheduled update is already being applied."],
  [
    "managed-service-handoff-started",
    "The update was handed off, but the result isn’t confirmed yet.",
  ],
  ["restart-health-pending", "OpenClaw hasn’t confirmed that the Gateway is ready yet."],
]);

type UpdateRunNoticeOptions = {
  detailsUrl?: string;
  settingsAvailable?: boolean;
  manualCommand?: string;
};

export function renderUpdateRunConversationOutcome(
  run: NoticeRun | undefined,
  { detailsUrl, settingsAvailable, manualCommand }: UpdateRunNoticeOptions = {},
): string | null {
  const withDetails = (
    text: string,
    fallback = settingsAvailable ? CHECK_UPDATES : CHECK_WITH_OPERATOR,
  ) =>
    detailsUrl
      ? `${text}\n\n[${detailsUrl.startsWith("/") ? RELATIVE_UPDATES_LABEL : "Open Updates"}](${detailsUrl})`
      : text + fallback;
  if (!run) {
    return withDetails("Couldn’t confirm the outcome of the update request.");
  }
  if (run.status === "running") {
    return null;
  }
  if (run.steps && isAcknowledgedAbandonedUpdateRun({ ...run, steps: run.steps })) {
    return withDetails(CONVERSATION_ABANDONED, settingsAvailable ? CHECK_UPDATES : "");
  }
  const repair = run.steps ? isUpdateRepairRun({ steps: run.steps }) : false;
  if (run.status === "failed" || run.status === "rolled-back") {
    const { phase, keptServing, serving } = updateRunFailureObservation(run);
    const description = FAILED_PHASE_DESCRIPTIONS.get(phase);
    const outcome =
      run.status === "rolled-back"
        ? CONVERSATION_ROLLBACK
        : repair
          ? CONVERSATION_REPAIR_FAILED
          : phase !== "requested" && description
            ? `The update failed ${description}.`
            : CONVERSATION_FAILED;
    return withDetails(
      serving && serving === run.before?.version && DISPLAY_VERSION.test(serving)
        ? `${outcome} The ${keptServing ? "current" : "previous"} version (${serving}) is still running.`
        : outcome,
    );
  }
  const finalVersion = run.after?.version;
  const version = finalVersion && DISPLAY_VERSION.test(finalVersion) ? finalVersion : undefined;
  const outcome =
    run.status === "succeeded"
      ? repair
        ? `OpenClaw completed the repair${version ? ` for ${version}` : ""}.`
        : `OpenClaw updated${version ? ` to ${version}` : ""}.`
      : run.reason === "downgrade-confirmation-required" && run.origin?.nextAction
        ? `${CONVERSATION_NOT_UPDATED} ${run.origin.nextAction}`
        : (CONVERSATION_SKIPPED.get(run.reason ?? "") ?? CONVERSATION_NOT_UPDATED);
  if (run.status === "skipped" && run.reason === "managed-service-handoff-unavailable") {
    // Render only the supported update command shape, never prose or arbitrary shell arguments.
    const command = /^openclaw update(?: --channel ([a-z-]+))?$/u.exec(manualCommand ?? "");
    const channel = command?.[1];
    if (command && (!channel || normalizeUpdateChannel(channel))) {
      return withDetails(
        `${outcome} Run \`openclaw update${channel ? ` --channel ${channel}` : ""}\` in a terminal on the Gateway host to continue.`,
        "",
      );
    }
    return withDetails(outcome);
  }
  const failed = lastFailedReportStep(updateFailureReportSteps(run.steps));
  if (failed) {
    return withDetails(
      `${outcome.slice(0, -1)}${failed.step === "plugins" ? CONVERSATION_PLUGIN_FAILURE : CONVERSATION_PARTIAL}`,
    );
  }
  return run.status === "succeeded" || run.reason === "already-current"
    ? outcome
    : withDetails(outcome);
}

const CONVERSATION_FAILURE_HEADLINES = new Set([
  CONVERSATION_FAILED,
  CONVERSATION_REPAIR_FAILED,
  CONVERSATION_ROLLBACK,
  ...[...FAILED_PHASE_DESCRIPTIONS.values()].map(
    (description) => `The update failed ${description}.`,
  ),
]);
const CONVERSATION_SERVING = new RegExp(
  ` The (?:current|previous) version \\(${VERSION_TOKEN}\\) is still running\\.$`,
  "u",
);
const CONVERSATION_OLDER = new RegExp(`^${CONVERSATION_NOT_UPDATED} ${VERSION_TOKEN} is older than `);
const CONVERSATION_SUCCESS = new RegExp(
  `^OpenClaw (?:updated(?: to ${VERSION_TOKEN})?|completed the repair(?: for ${VERSION_TOKEN})?)\\.$`,
  "u",
);

function isUpdateRunConversationOutcome(text: string): boolean {
  if (CONVERSATION_FAILURE_HEADLINES.has(text.replace(CONVERSATION_SERVING, ""))) {
    return true;
  }
  const partial = [CONVERSATION_PLUGIN_FAILURE, CONVERSATION_PARTIAL].find((ending) =>
    text.endsWith(ending),
  );
  const outcome = partial ? `${text.slice(0, -partial.length)}.` : text;
  return (
    CONVERSATION_SUCCESS.test(outcome) ||
    [...CONVERSATION_SKIPPED.values()].includes(outcome) ||
    outcome === CONVERSATION_NOT_UPDATED ||
    CONVERSATION_OLDER.test(outcome) ||
    outcome === "A previous update still holds this installation." ||
    (!partial &&
      (outcome === CONVERSATION_ABANDONED ||
        outcome === "OpenClaw reconciled an abandoned update."))
  );
}

export function isUpdateRunTerminalNoticeText(text: string): boolean {
  const outcome = text.replace(
    /\n\n\[(.+)\]\(((?:https:\/\/[^\s/()]+)?\/[^\s()]*settings\/updates)\)$/u,
    (link, label: string, url: string) =>
      label === "Open Updates" || (label === RELATIVE_UPDATES_LABEL && url.startsWith("/"))
        ? ""
        : link,
  );
  if (
    isUpdateRunConversationOutcome(
      outcome.endsWith(CHECK_UPDATES)
        ? outcome.slice(0, -CHECK_UPDATES.length)
        : outcome.endsWith(CHECK_WITH_OPERATOR)
          ? outcome.slice(0, -CHECK_WITH_OPERATOR.length)
          : outcome,
    )
  ) {
    return true;
  }
  const currentText = text.replace(
    "\nFor details, open Settings → Updates in the Control UI or run `openclaw update status` in your terminal.",
    "\nFor details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.",
  );
  const summaryText = currentText.replace(/\nSettings changed:\n(?:- [^\n]+\n)+/u, "\n");
  const lines = summaryText.split("\n");
  if (
    /^(?:Failed step: .+|Plugin maintenance didn't finish|Some update work didn't finish)\./u.test(
      lines[1] ?? "",
    ) &&
    (lines.slice(2).join("\n").startsWith("Next: ") ||
      (lines.length === 3 && lines[2] === UPDATE_RUN_DETAILS))
  ) {
    const headline = lines[0] ?? "";
    if (/^⚠️ OpenClaw (?:updated(?: to .+)?|repair completed(?: for .+)?)\.$/u.test(headline)) {
      return true;
    }
    for (const skippedHeadline of SKIPPED_UPDATE_RUN_HEADLINES.values()) {
      if (headline === skippedHeadline) {
        return true;
      }
    }
    return headline === "ℹ️ OpenClaw wasn't updated.";
  }
  if (/^✅ OpenClaw (?:updated(?: to .+)?|repair completed(?: for .+)?)\.$/u.test(lines[0] ?? "")) {
    const advice = lines
      .slice(
        lines[0]?.startsWith("✅ OpenClaw repair completed") &&
          lines[1]?.startsWith("Repaired update: ")
          ? 2
          : 1,
      )
      .join("\n");
    return advice.startsWith("Next: ") || advice === UPDATE_RUN_DETAILS;
  }
  const repairFailure = /^⚠️ OpenClaw (?:repair failed: .+|couldn't finish the repair)\.$/u.test(
    lines[0] ?? "",
  );
  if (
    (lines[0] === UPDATE_RUN_HEADLINES.get("failed") ||
      lines[0] === UPDATE_RUN_HEADLINES.get("rolled-back") ||
      repairFailure) &&
    lines.length >= 3 &&
    lines.length <= 4
  ) {
    const failure = (lines.length === 4 ? lines[2] : lines[1]) ?? "";
    const operation = failure.startsWith("Repair failed ") ? "Repair" : "Update";
    if (
      (lines.length === 3 ||
        /^(?:The previous version \(.+\) is still serving|The current version \(.+\) is still running)\.$/u.test(
          lines[1] ?? "",
        )) &&
      [...FAILED_PHASE_DESCRIPTIONS.values(), UNKNOWN_FAILED_PHASE].some(
        (description) =>
          (failure.startsWith(`${operation} failed ${description} (`) &&
            /\)\.(?: .+)?$/u.test(failure)) ||
          failure === `${operation} failed ${description}.` ||
          failure.startsWith(`${operation} failed ${description}. `),
      )
    ) {
      return true;
    }
  }
  if (summaryText === `ℹ️ OpenClaw abandoned update reconciled.\n${UPDATE_RUN_DETAILS}`) {
    return true;
  }
  return (
    [...UPDATE_RUN_HEADLINES.keys()].some(
      (status) =>
        status !== "running" &&
        (summaryText === renderUpdateRunSummary({ status, reason: null }) ||
          summaryText === `${UPDATE_RUN_HEADLINES.get(status)}\n${UPDATE_RUN_DETAILS}`),
    ) ||
    [null, ...SKIPPED_UPDATE_RUN_HEADLINES.keys()].some(
      (reason) => summaryText === renderUpdateRunSummary({ status: "skipped", reason }),
    )
  );
}

export function renderUpdateRunNotice(
  run: NoticeRun & Pick<UpdateRunRecord, "phase">,
  kind: UpdateRunNoticeKind,
  options?: UpdateRunNoticeOptions,
): string | null {
  if (kind === "finished") {
    return renderUpdateRunConversationOutcome(run, options);
  }
  const noticePhase = kind === "ack" || kind === "parking" ? "requested" : kind;
  if (run.status !== "running" || run.phase !== noticePhase) {
    return null;
  }
  if (kind === "ack") {
    return "⬆️ Updating OpenClaw… You'll get a message here when it's done.";
  }
  if (kind === "activating" || kind === "parking") {
    return "⏳ Preparing to restart OpenClaw… The update is not complete yet.";
  }
  return "🔁 Checking that OpenClaw is ready…";
}
