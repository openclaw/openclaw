import { clampTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { completionRequiresMessageToolDelivery } from "../../auto-reply/reply/completion-delivery-policy.js";
import { getRuntimeConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { scheduleSessionDelivery } from "../../infra/session-delivery-queue-runtime.js";
import {
  enqueueClaimedSessionDelivery,
  releaseSessionDeliveryClaim,
} from "../../infra/session-delivery-queue-storage.js";
import {
  SessionDeliveryDeadLetteredError,
  type SessionDeliveryRequesterBinding,
} from "../../infra/session-delivery-queue.records.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { INTERNAL_PROVENANCE_SOURCE_CHANNEL } from "../../sessions/input-provenance.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { AgentGeneratedAttachment } from "../generated-attachments.js";
import { resolveGeneratedMediaSessionDeliveryRoute } from "../subagents/announce/subagent-announce-origin.js";

const log = createSubsystemLogger("agents/tools/generated-media-delivery");

/** Sends generated files to the chat that asked for them, exactly once per `id`. */
export async function sendGeneratedMedia(params: {
  id: string;
  requester: SessionDeliveryRequesterBinding;
  entry: SessionEntry;
  origin: DeliveryContext | undefined;
  sourceTool: string;
  sourceSessionKey: string;
  files: Record<string, AgentGeneratedAttachment>;
  isSourceCurrent: () => boolean;
}): Promise<"sent" | "queued" | "failed"> {
  const { sessionKey } = params.requester;
  const cfg = getRuntimeConfig();
  const { route, deliveryContext } = resolveGeneratedMediaSessionDeliveryRoute({
    sessionKey,
    requesterSessionOrigin: params.origin,
  });
  const messageToolOnly =
    route.channel !== INTERNAL_MESSAGE_CHANNEL &&
    completionRequiresMessageToolDelivery({
      cfg,
      requesterSessionKey: sessionKey,
      targetRequesterSessionKey: sessionKey,
      requesterEntry: params.entry,
      directOrigin: deliveryContext,
      requesterSessionOrigin: params.origin,
    });
  const context = captureOpenClawStateWorkerContext();
  let queued: Awaited<ReturnType<typeof enqueueClaimedSessionDelivery>>;
  try {
    queued = await enqueueClaimedSessionDelivery(
      {
        kind: "agentTurn",
        sessionKey,
        messageId: `${params.id}:agent-loop`,
        idempotencyKey: `${params.id}:agent-loop`,
        route,
        ...(deliveryContext ? { deliveryContext } : {}),
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: params.sourceSessionKey,
          sourceChannel: INTERNAL_PROVENANCE_SOURCE_CHANNEL,
          sourceTool: params.sourceTool,
        },
        sourceReplyDeliveryMode: messageToolOnly ? "message_tool_only" : "automatic",
        expectedMediaUrls: Object.keys(params.files),
        expectedMediaAttachments: params.files,
        requesterBinding: params.requester,
      },
      clampTimerTimeoutMs(cfg.agents?.defaults?.subagents?.announceTimeoutMs) ?? 120_000,
      {
        ...context,
        admission: {
          ...context.admission,
          assertCurrent: () => {
            context.admission.assertCurrent();
            if (!params.isSourceCurrent()) {
              throw new SessionDeliveryDeadLetteredError("media completion source owner changed");
            }
          },
        },
      },
    );
  } catch (error) {
    log.warn("Generated media could not be saved for sending", {
      error: formatErrorMessage(error),
    });
    return "failed";
  }
  if (queued.status === "completed") {
    return "sent";
  }
  if (queued.status === "failed") {
    return "failed";
  }
  if (queued.claimed) {
    await releaseSessionDeliveryClaim(queued.id, context).catch((error: unknown) => {
      log.warn("Generated media stays claimed until recovery", {
        error: formatErrorMessage(error),
      });
    });
  }
  await scheduleSessionDelivery(queued.id, context).catch((error: unknown) => {
    log.warn("Generated media waits for recovery", { error: formatErrorMessage(error) });
  });
  return "queued";
}
