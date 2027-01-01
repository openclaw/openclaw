import { createDefaultDeps } from "../cli/deps.js";
import type { CliDeps } from "../cli/deps.types.js";
import { getRuntimeConfig } from "../config/config.js";
import { withTranscriptWriteSequence } from "../config/sessions/session-accessor.js";
import { projectAssistantTranscriptText } from "../config/sessions/transcript-assistant-delivery-read.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context-store.js";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  captureDeliveryQueueStateContext,
  type DeliveryQueueStateContext,
} from "../infra/delivery-queue-state-context.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { RestartSentinelPayload } from "../infra/restart-sentinel.js";
import {
  isUpdateRunTerminalNoticeText,
  renderUpdateRunNotice,
  type UpdateRunNoticeKind,
} from "../infra/update-run-conversation-notice.js";
import {
  hasUpdateChatOrigin,
  wasUpdateNoticeRejected,
  type UpdateRunRecord,
} from "../infra/update-run-record.js";
import {
  recordUpdateRunPhaseAsync as recordUpdateRunPhase,
  recordUpdateRunStepAsync as recordUpdateRunStep,
  recordUpdateRunVerificationAsync as recordUpdateRunVerification,
} from "../infra/update-run-write.async.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  findGatewayLifecycleNoticeOwner,
  sendGatewayLifecycleNotice,
} from "./server-restart-sentinel-notice.js";
import { resolveUpdateNoticeDetails } from "./update-run-notice-links.js";
import {
  authorizeUpdateRunNoticeTarget,
  checkCapturedNoticeTarget,
  recordUpdateRunNoticeSkipped,
  resolveUpdateRunNoticeTarget,
} from "./update-run-notice-target.js";

const log = createSubsystemLogger("gateway/update-run");

export async function appendUpdateRunFinishedNotice(
  params: Parameters<typeof appendAssistantMessageToSessionTranscript>[0] & {
    expectedSessionId: string;
    idempotencyKey: string;
  },
) {
  const previous = await withTranscriptWriteSequence(
    {
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      sessionId: params.expectedSessionId,
      storePath: params.storePath,
    },
    async (transcript) => {
      const facts = await transcript.readMessageFacts({ idempotencyKeys: [params.idempotencyKey] });
      return projectAssistantTranscriptText(
        facts.messagesByIdempotencyKey.get(params.idempotencyKey),
      );
    },
  );
  return appendAssistantMessageToSessionTranscript({
    ...params,
    text: previous && isUpdateRunTerminalNoticeText(previous.text) ? previous.text : params.text,
  });
}

export async function createUpdateRunNotifier(
  initial: UpdateRunRecord,
  getConfig: () => OpenClawConfig = getRuntimeConfig,
  deps: CliDeps = createDefaultDeps(),
  target?: Awaited<ReturnType<typeof resolveUpdateRunNoticeTarget>>,
  context: DeliveryQueueStateContext = captureDeliveryQueueStateContext(),
  restart?: RestartSentinelPayload,
) {
  const env = context.workerContext.environment;
  const noticeThread = initial.origin.noticeThread ?? restart?.stats?.noticeThread;
  const saved =
    initial.origin.deliveryContext ??
    (noticeThread && restart?.deliveryContext
      ? { ...restart.deliveryContext, threadId: restart.threadId }
      : undefined);
  const noticeTarget = !hasUpdateChatOrigin(initial)
    ? { kind: "none" as const, reason: "no delivery target" }
    : (target ??
      (await resolveUpdateRunNoticeTarget({
        cfg: getConfig(),
        sessionKey: initial.origin.sessionKey,
        captured: noticeThread,
        explicitDeliveryContext: saved,
        threadId: saved?.threadId,
        env,
      })));
  const { sessionKey } = initial.origin;
  return (
    run: UpdateRunRecord,
    kind: UpdateRunNoticeKind,
    startup?: Pick<Parameters<typeof sendGatewayLifecycleNotice>[0], "onThreadOwnerUnavailable">,
  ) =>
    runWithoutOwnedSessionTranscriptWrites(async () => {
      const milestone = kind === "parking" ? "activating" : kind;
      const noticeStep =
        kind === "finished"
          ? undefined
          : run.steps.find((step) => step.step === `notice:${milestone}`);
      const rejected = kind !== "finished" && wasUpdateNoticeRejected(run.steps, milestone);
      const recorded =
        kind === "finished"
          ? run.verification.noticeDelivered === true
          : !rejected && noticeStep?.status === "completed";
      if (rejected || recorded || noticeStep?.status === "skipped") {
        return {
          delivered: false,
          owned: recorded,
          ...(kind === "ack" && !recorded ? { skipped: true } : {}),
        };
      }
      const recordNoticeStep = (status: "completed" | "skipped", detail?: string) =>
        recordUpdateRunStep(
          run.runId,
          {
            step: `notice:${milestone}`,
            status,
            endedAtMs: Date.now(),
            ...(detail ? { detail } : {}),
          },
          { env },
        );
      const cfg = getConfig();
      const currentTarget = checkCapturedNoticeTarget(
        authorizeUpdateRunNoticeTarget(cfg, noticeTarget),
        noticeThread,
      );
      const message = renderUpdateRunNotice(
        run,
        kind,
        kind === "finished" && currentTarget.kind !== "none"
          ? resolveUpdateNoticeDetails(
              cfg,
              currentTarget.kind === "internal" ? "internal" : "channel",
            )
          : undefined,
      );
      if (!message) {
        return { delivered: false, owned: false };
      }
      const deliveryIntentId = `update-run-${milestone}:${run.runId}`;
      const skipNotice = async (reason: string) => {
        if (kind === "finished") {
          await recordUpdateRunNoticeSkipped(run.runId, reason, env);
        }
        if (kind !== "finished") {
          await recordNoticeStep("skipped", reason);
        }
        return {
          delivered: false,
          owned: kind === "finished",
          ...(kind === "ack" ? { skipped: true } : {}),
        };
      };
      if (kind === "finished") {
        const custody = await findGatewayLifecycleNoticeOwner(deliveryIntentId, context);
        if (custody) {
          return custody.rejectionReason !== undefined
            ? skipNotice(custody.rejectionReason)
            : { delivered: false, owned: true };
        }
      }
      if (kind === "ack" && currentTarget.kind === "route") {
        await recordUpdateRunPhase(
          run.runId,
          run.phase,
          {
            origin: { deliveryContext: currentTarget.deliveryContext },
          },
          { env },
        );
      }
      if (currentTarget.kind === "none") {
        return skipNotice(currentTarget.reason);
      }
      let delivered: boolean;
      if (currentTarget.kind === "route") {
        const result = await sendGatewayLifecycleNotice(
          {
            ...currentTarget.route,
            cfg,
            deps,
            noticeThread,
            onThreadOwnerUnavailable: startup?.onThreadOwnerUnavailable,
            sessionKey,
            message,
            deliveryIntentId,
          },
          context,
        );
        // Terminal completions are recorded with the queue transaction.
        // Only the producer can distinguish a refused ACK from a failed tombstone.
        if (kind !== "finished" && result.rejectionReason !== undefined) {
          return skipNotice(result.rejectionReason);
        }
        delivered = result.delivered;
      } else {
        const internal = currentTarget.session;
        const append =
          kind === "finished"
            ? appendUpdateRunFinishedNotice
            : appendAssistantMessageToSessionTranscript;
        const notice = await append({
          agentId: internal.agentId,
          sessionKey: internal.canonicalKey,
          expectedSessionId: internal.entry.sessionId,
          expectedLifecycleRevision: internal.entry.lifecycleRevision ?? null,
          storePath: internal.storePath,
          text: message,
          idempotencyKey: deliveryIntentId,
        }).catch((error: unknown) => ({ ok: false as const, reason: formatErrorMessage(error) }));
        delivered = notice.ok;
        if (!notice.ok) {
          log.warn(`update run notice append failed: ${notice.reason}`);
        }
      }
      const custody =
        currentTarget.kind === "route"
          ? await findGatewayLifecycleNoticeOwner(deliveryIntentId, context)
          : null;
      if (custody?.rejectionReason !== undefined) {
        return skipNotice(custody.rejectionReason);
      }
      const owned =
        delivered ||
        custody?.status === "pending" ||
        custody?.status === "completed" ||
        (kind === "finished" && custody?.status === "failed");
      if (delivered && kind === "finished") {
        await recordUpdateRunVerification(run.runId, { noticeDelivered: true }, { env });
      }
      if (owned && kind !== "finished") {
        await recordNoticeStep("completed");
      }
      return { delivered, owned };
    });
}

export async function notifyUpdateRunPhase(run: UpdateRunRecord): Promise<void> {
  if (run.phase === "activating" || run.phase === "finished") {
    const notify = await createUpdateRunNotifier(run);
    await notify(run, run.phase);
  }
}
