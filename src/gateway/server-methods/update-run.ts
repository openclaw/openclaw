import { isControlUiClient } from "../../../packages/gateway-protocol/src/client-info.js";
import { prepareCommandOwnerAuthority } from "../../auto-reply/command-owner-facts.js";
import { formatRecoveryCommand } from "../../cli/command-format.js";
import { UpdatePreMutationError } from "../../cli/update-cli/shared.js";
import { formatCommandOwnerHint } from "../../commands/doctor-command-owner.js";
import { isRestartEnabled } from "../../config/commands.flags.js";
import { compareSemverStrings } from "../../infra/npm-registry-spec.js";
import { resolveGatewayUpdateRefusal } from "../../infra/process-respawn.js";
import { beginGatewayUpdatePreparation } from "../../infra/restart-pending.js";
import { normalizeGatewayRestartDelayMs, scheduleGatewayRestart } from "../../infra/restart.js";
import {
  normalizeUpdateChannel,
  resolveEffectiveUpdateChannel,
} from "../../infra/update-channels.js";
import { currentUpdateCheckLifecycle } from "../../infra/update-check-lifecycle.js";
import { devUpdateTargetFromGitTarget } from "../../infra/update-dev-target.js";
import { resolveStartupInstallStatus } from "../../infra/update-install-status.js";
import type { StartupInstallStatus } from "../../infra/update-install-status.types.js";
import { renderUpdateRunNotice } from "../../infra/update-run-conversation-notice.js";
import { UPDATE_RESTART_WAIT_STEP } from "../../infra/update-run-record.js";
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
import { GATEWAY_EVENT_UPDATE_RUN_CHANGED } from "../events.js";
import { wakeUpdateRunWatcher } from "../update-run-watcher.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";
import { admitGatewayUpdateRequest, readSavedUpdateChannel } from "./update-admission.js";
import { updateRecoveryCleanupHandler } from "./update-cleanup.js";
import { updateReportHandler } from "./update-report.js";
import { updateStatusHandlers } from "./update-status.js";

export const updateRunHandler: GatewayRequestHandler = async (request) => {
  const { respond, client, context } = request;
  using _ = beginGatewayUpdatePreparation(currentUpdateCheckLifecycle().signal);
  const installed = await readInstallStatus();
  const params = await admitGatewayUpdateRequest(request, installed.root ?? installed.status.root);
  if (!params) {
    return;
  }
  const refusal = await resolveGatewayUpdateRefusal();
  if (refusal) {
    context.logGateway?.warn(`update.run refused: ${refusal.message}`);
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
  const internalChat = isInternalMessageChannel(requester?.channel);
  const sessionKey = requester?.channel ? params.sessionKey : undefined;
  if (requester?.channel && !internalChat) {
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
  const adoption = currentUpdateCheckLifecycle().campaign?.adopt(
    params.target ? devUpdateTargetFromGitTarget(params.target) : undefined,
  );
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
  const channel = await readSavedUpdateChannel(config);
  const sha =
    params.target?.upstreamSha ??
    (campaign?.target.kind === "git" ? campaign.target.upstreamSha : undefined);
  const tag = campaign?.target.kind === "package" ? campaign.target.version : undefined;
  const noticeInApp =
    !requester?.channel &&
    !client?.internal?.syntheticClient &&
    isControlUiClient(client?.connect.client);
  const trigger = requester?.channel
    ? "chat"
    : noticeInApp || isBrowserOperatorUiClient(client?.connect.client)
      ? "control-ui"
      : "api";
  const run = await createUpdateRunAsync({
    trigger: campaign ? "campaign" : trigger,
    origin: {
      ...(noticeInApp ? { noticeSurface: "app" as const } : {}),
      ...(campaign ? { campaignId: campaign.campaignId } : {}),
      ...(requester ? { requester } : {}),
      ...(sessionKey ? { sessionKey } : {}),
      ...(internalChat ? { deliveryContext: { channel: INTERNAL_MESSAGE_CHANNEL } } : {}),
    },
    before: { version: VERSION },
    ...(sha ? { target: { kind: "git", sha } } : {}),
    ...(tag ? { target: { kind: "package", version: tag } } : {}),
  });
  if (campaign) {
    currentUpdateCheckLifecycle().campaign?.bindRun(campaign.campaignId, run.runId);
  }
  if (noticeInApp) {
    context.broadcast?.(GATEWAY_EVENT_UPDATE_RUN_CHANGED, {
      runId: run.runId,
      phase: run.phase,
      status: run.status,
      updatedAtMs: run.updatedAtMs,
    });
  }
  context.logGateway?.info(
    `update.run ${run.runId} ${formatControlPlaneActor(resolveControlPlaneActor(client))}`,
  );
  const { createUpdateRunNotifier } = await import("../update-run-notice.runtime.js");
  const notify = await createUpdateRunNotifier(run, () => context.getRuntimeConfig(), context.deps);
  const ack = await notify(run, "ack");
  respond(true, {
    runId: run.runId,
    ok: true,
    ackDelivered: ack.delivered,
    ackQueued: ack.owned,
    ...(noticeInApp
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
    installKind: installed.status.installKind,
    channel,
    git: installed.status.git,
    sha,
    tag,
    timeoutMs: params.timeoutMs,
    acceptCapabilities: params.acceptCapabilities,
    restartDelayMs: params.restartDelayMs,
    sessionKey,
    refuseOlder: trigger !== "api" || client?.internal?.syntheticClient,
  }).catch((error: unknown) => {
    context.logGateway?.warn(`update.run ${run.runId} failed: ${String(error)}`);
  });
};

async function runUpdateInBackground(
  runId: string,
  options: {
    root: string;
    installKind: StartupInstallStatus["status"]["installKind"];
    channel: ReturnType<typeof normalizeUpdateChannel>;
    git?: { tag?: string | null; branch?: string | null };
    sha?: string;
    tag?: string;
    timeoutMs?: number;
    acceptCapabilities?: boolean;
    restartDelayMs?: number;
    sessionKey?: string;
    refuseOlder?: boolean;
  },
) {
  const { signal } = currentUpdateCheckLifecycle();
  using _ = beginGatewayUpdatePreparation(signal);
  const channel = resolveEffectiveUpdateChannel({
    configChannel: options.channel,
    currentVersion: VERSION,
    installKind: options.installKind,
    git: options.git,
  }).channel;
  const outcome = await prepareUpdate({
    runId,
    runningRoot: options.root,
    runningVersion: VERSION,
    channel,
    sha: options.sha,
    tag: options.tag,
    timeoutMs: options.timeoutMs,
    acceptCapabilities: options.acceptCapabilities,
    admitTarget: async (_current, version) => {
      if (options.refuseOlder && (compareSemverStrings(VERSION, version ?? null) ?? 0) > 0) {
        const message = `${version} is older than the running ${VERSION}, so nothing was changed. To go back on purpose, run \`${formatRecoveryCommand(`openclaw update --tag ${version}`)}\` in a terminal on the Gateway host. The next release newer than ${VERSION} installs normally.`;
        throw new UpdatePreMutationError("downgrade-confirmation-required", message);
      }
    },
    signal,
  });
  const restart = {
    reason: "update.run",
    updateRunId: runId,
    sessionKey: options.sessionKey,
    delayMs: normalizeGatewayRestartDelayMs(options.restartDelayMs),
  };
  if (outcome.status === "pending" || (outcome.status === "current" && outcome.pluginsChanged)) {
    scheduleGatewayRestart(restart);
    if (outcome.status === "pending") {
      await recordUpdateRunPhaseAsync(runId, "restarting", {
        step: { step: UPDATE_RESTART_WAIT_STEP, status: "in_progress", startedAtMs: Date.now() },
      });
    }
  }
}

async function readInstallStatus() {
  const lifecycle = currentUpdateCheckLifecycle();
  return await lifecycle.run((signal) =>
    resolveStartupInstallStatus(false, signal, lifecycle.installStatus),
  );
}

export const routedUpdateHandlers: GatewayRequestHandlers = {
  ...updateStatusHandlers,
  "update.report": updateReportHandler,
  "update.recovery.cleanup": updateRecoveryCleanupHandler,
  "update.run": updateRunHandler,
};
