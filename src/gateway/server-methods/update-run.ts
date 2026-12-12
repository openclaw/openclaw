// `update.run`: admit the request, record the run, answer with its ID, then prepare the
// release in the background. A pending trial ends with a cooperative restart; the launcher
// switches and the Gateway that starts next finishes the run (src/update/gateway-trial.ts).
import { prepareCommandOwnerAuthority } from "../../auto-reply/command-owner-facts.js";
import { formatCommandOwnerHint } from "../../commands/doctor-command-owner.js";
import { isRestartEnabled } from "../../config/commands.flags.js";
import { resolveGatewayUpdateRefusal } from "../../infra/process-respawn.js";
import { normalizeGatewayRestartDelayMs, scheduleGatewayRestart } from "../../infra/restart.js";
import {
  normalizeUpdateChannel,
  resolveEffectiveUpdateChannel,
  type UpdateChannel,
} from "../../infra/update-channels.js";
import { currentUpdateCheckLifecycle } from "../../infra/update-check-lifecycle.js";
import { devUpdateTargetFromGitTarget } from "../../infra/update-dev-target.js";
import type { UpdateInstallKind } from "../../infra/update-install-kind.js";
import { resolveStartupInstallStatus } from "../../infra/update-install-status.js";
import type { StartupInstallStatus } from "../../infra/update-install-status.types.js";
import { UpdatePreMutationError } from "../../infra/update-pre-mutation-error.js";
import { renderUpdateRunNotice } from "../../infra/update-run-notice.js";
import {
  createUpdateRunAsync,
  recordUpdateRunPhaseAsync,
} from "../../infra/update-run-write.async.js";
import { resolveUnmanagedUpdateInstallReason } from "../../infra/update-runner-install-surface.js";
import { prepareUpdate } from "../../update/run.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isBrowserOperatorUiClient,
  isInternalMessageChannel,
} from "../../utils/message-channel.js";
import { VERSION } from "../../version.js";
import { formatControlPlaneActor, resolveControlPlaneActor } from "../control-plane-audit.js";
import { wakeUpdateRunWatcher } from "../update-run-watcher.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";
import { admitGatewayUpdateRequest } from "./update-admission.js";
import { appUpdateNoticePublisher } from "./update-app-notice.js";
import { updateRecoveryCleanupHandler } from "./update-cleanup.js";
import { updateReportHandler } from "./update-report.js";
import { updateStatusHandlers } from "./update-status.js";

export const updateRunHandler: GatewayRequestHandler = async (request) => {
  const { respond, client, context } = request;
  const installed = await readInstallStatus();
  const params = await admitGatewayUpdateRequest(request, installed.root ?? installed.status.root);
  if (!params) {
    return;
  }
  const refusal = resolveGatewayUpdateRefusal();
  if (refusal) {
    respond(true, {
      runId: null,
      ok: false,
      code: refusal.reason,
      message: refusal.message,
      result: { status: "skipped", reason: refusal.reason },
    });
    return;
  }
  const root = installed.root ?? installed.status.root;
  if (
    !root ||
    (installed.status.installKind !== "git" && installed.status.installKind !== "package")
  ) {
    const reason = resolveUnmanagedUpdateInstallReason();
    respond(true, {
      runId: null,
      ok: false,
      code: reason,
      message: "Update this installation with its original installation method.",
      result: { status: "skipped", reason },
    });
    return;
  }
  const config = context.getRuntimeConfig();
  const requester = params.requester;
  const fromChat = Boolean(requester?.channel && !isInternalMessageChannel(requester.channel));
  if (fromChat && requester) {
    const authority = await prepareCommandOwnerAuthority(config, requester);
    const reason = !authority?.isCurrent(config)
      ? "owner_required"
      : !isRestartEnabled(config)
        ? "restart-disabled"
        : undefined;
    if (reason) {
      const message =
        reason === "owner_required"
          ? `Only the OpenClaw owner can start an update from chat. ${formatCommandOwnerHint({ cfg: config, channel: requester.channel, accountId: requester.accountId, id: requester.senderId })}`
          : "Updates from chat are disabled (commands.restart=false). Use the OpenClaw app or ask the Gateway operator to update OpenClaw.";
      respond(true, {
        runId: null,
        ok: false,
        code: reason,
        message,
        result: { status: "skipped", reason },
      });
      return;
    }
  }
  // A scheduled campaign pins its commit; validate before its owner enters applying.
  const campaignOwner = currentUpdateCheckLifecycle().campaign;
  const resolveChannel = (sha?: string) =>
    resolveEffectiveUpdateChannel({
      configChannel: normalizeUpdateChannel(config.update?.channel),
      currentVersion: VERSION,
      installKind: installed.status.installKind,
      git: installed.status.git,
      gitTarget: { sha },
    }).channel;
  let channel!: UpdateChannel;
  let adoption: ReturnType<NonNullable<typeof campaignOwner>["adopt"]> | undefined;
  try {
    adoption = campaignOwner?.adopt(
      params.target ? devUpdateTargetFromGitTarget(params.target) : undefined,
      (target) => {
        channel = resolveChannel(target.kind === "git" ? target.upstreamSha : undefined);
      },
    );
    if (!adoption || adoption.status === "absent") {
      channel = resolveChannel(params.target?.upstreamSha);
    }
  } catch (error) {
    if (!(error instanceof UpdatePreMutationError)) throw error;
    // An admitted request with no run uses the normal refusal payload so the CLI can
    // restore its provisional channel write without treating dispatch as uncertain.
    respond(true, {
      runId: null,
      ok: false,
      code: error.reason,
      message: error.message,
      result: { status: "error", reason: error.reason },
    });
    return;
  }
  if (adoption?.status === "mismatch" || adoption?.status === "applying") {
    const reason =
      adoption.status === "mismatch"
        ? "update-target-campaign-mismatch"
        : "update-campaign-applying";
    respond(true, {
      runId: null,
      ok: false,
      code: reason,
      message:
        adoption.status === "mismatch"
          ? "A scheduled update targets a different commit. Update without --sha to apply it."
          : "A scheduled update is being applied. Try again in a few minutes.",
      result: { status: "skipped", reason },
    });
    return;
  }
  const campaign = adoption?.status === "adopted" ? adoption : undefined;
  const sha =
    params.target?.upstreamSha ??
    (campaign?.target.kind === "git" ? campaign.target.upstreamSha : undefined);
  const tag = campaign?.target.kind === "package" ? campaign.target.version : undefined;
  const trigger = fromChat
    ? "chat"
    : isBrowserOperatorUiClient(client?.connect.client) || params.sessionKey
      ? "control-ui"
      : "api";
  // Desktop and browser requests see the run outside the conversation, as package installs do.
  const publishAppUpdate = fromChat
    ? undefined
    : appUpdateNoticePublisher(request, requester?.channel);
  const run = await createUpdateRunAsync({
    trigger: campaign ? "campaign" : trigger,
    origin: {
      ...(publishAppUpdate ? { noticeSurface: "app" as const } : {}),
      ...(campaign ? { campaignId: campaign.campaignId } : {}),
      ...(requester ? { requester } : {}),
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      ...(fromChat ? {} : { deliveryContext: { channel: INTERNAL_MESSAGE_CHANNEL } }),
    },
    before: { version: VERSION },
    ...(sha ? { target: { kind: "git", sha } } : {}),
    ...(tag ? { target: { kind: "package", version: tag } } : {}),
  });
  if (campaign) {
    currentUpdateCheckLifecycle().campaign?.bindRun(campaign.campaignId, run.runId);
  }
  publishAppUpdate?.(run);
  context.logGateway?.info(
    `update.run ${run.runId} ${formatControlPlaneActor(resolveControlPlaneActor(client))}`,
  );
  // The requester hears that the update started; the Gateway after the switch sends the outcome.
  // The notifier writes nothing for an app-surface run.
  const { createUpdateRunNotifier } = await import("../update-run-notice.runtime.js");
  const notify = await createUpdateRunNotifier(run, () => context.getRuntimeConfig(), context.deps);
  const ack = await notify(run, "ack");
  respond(true, {
    runId: run.runId,
    ok: true,
    ackDelivered: ack.delivered,
    ackQueued: ack.owned,
    ...(publishAppUpdate
      ? { noticeInApp: true }
      : ack.skipped
        ? {
            acknowledgement:
              "⬆️ Updating OpenClaw… Automatic completion notices aren’t available for this conversation. Open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.",
            message:
              "Reply with the update acknowledgement. Do not wait for a completion notice, run shell commands, or restart anything.",
          }
        : { acknowledgement: renderUpdateRunNotice(run, "ack") ?? undefined }),
    result: { status: "ok", mode: "unknown", steps: [], durationMs: 0 },
  });
  wakeUpdateRunWatcher(run.runId);
  void runUpdateInBackground(run.runId, {
    root,
    admittedInstallKind: installed.status.installKind,
    channel,
    sha,
    tag,
    timeoutMs: params.timeoutMs,
    acceptCapabilities: params.acceptCapabilities,
    restartDelayMs: params.restartDelayMs,
    sessionKey: params.sessionKey,
  }).catch((error: unknown) => {
    context.logGateway?.warn(`update.run ${run.runId} failed: ${String(error)}`);
  });
};

async function runUpdateInBackground(
  runId: string,
  options: {
    root: string;
    admittedInstallKind: UpdateInstallKind;
    channel: UpdateChannel;
    sha?: string;
    tag?: string;
    /** The requester's overall budget (`timeoutMs`). */
    timeoutMs?: number;
    acceptCapabilities?: boolean;
    /** The requester's `restartDelayMs`, as the package route honors it. */
    restartDelayMs?: number;
    sessionKey?: string;
  },
) {
  const outcome = await prepareUpdate({
    runId,
    runningRoot: options.root,
    admittedInstallKind: options.admittedInstallKind,
    runningVersion: VERSION,
    channel: options.channel,
    sha: options.sha,
    tag: options.tag,
    timeoutMs: options.timeoutMs,
    acceptCapabilities: options.acceptCapabilities,
  });
  const restart = {
    reason: "update.run",
    updateRunId: runId,
    sessionKey: options.sessionKey,
    delayMs: normalizeGatewayRestartDelayMs(options.restartDelayMs),
  };
  // Core activation and changed plugins use the same process-replacing restart.
  if (outcome.status === "pending" || (outcome.status === "current" && outcome.restartRequired)) {
    scheduleGatewayRestart(restart);
    if (outcome.status === "pending") {
      await recordUpdateRunPhaseAsync(runId, "restarting");
    }
  }
}

/** The install facts update admission and `update.status` already use. */
async function readInstallStatus() {
  const lifecycle = currentUpdateCheckLifecycle();
  return await lifecycle.run((signal) =>
    resolveStartupInstallStatus(false, signal, lifecycle.installStatus),
  );
}

/** All owned installs update through prepared releases. */
export const routedUpdateHandlers: GatewayRequestHandlers = {
  ...updateStatusHandlers,
  "update.report": updateReportHandler,
  "update.recovery.cleanup": updateRecoveryCleanupHandler,
  "update.run": updateRunHandler,
};
