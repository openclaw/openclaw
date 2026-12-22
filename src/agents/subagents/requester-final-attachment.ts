import {
  getAgentEventLifecycleGeneration,
  registerAgentEventLifecycleRotationHandler,
} from "../../infra/agent-events.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const REQUESTER_FINAL_ATTACHMENT_KEY = Symbol.for("openclaw.subagents.requesterFinalAttachment");
const REQUESTER_FINAL_ATTACHMENT_MAX_TTL_MS = 2 * 60 * 60 * 1_000;

type RequesterFinalAttachmentOwner = {
  requesterAgentId: string;
  requesterSessionKey: string;
};

type RequesterFinalAttachmentBatch = {
  batchRunIds: readonly string[];
  rearmGeneration: number;
};

type RequesterFinalAttachment = {
  requesterSessionId: string;
  requesterTurnRunId: string;
  lifecycleGeneration: string;
  expiresAt: number;
  append: (text: string, hasPendingSiblings?: boolean) => boolean;
  batch?: { pendingRunIds: Set<string>; rearmGeneration: number };
};

type RequesterFinalAttachmentState = {
  byOwner: Map<string, RequesterFinalAttachment>;
};

const state = resolveGlobalSingleton<RequesterFinalAttachmentState>(
  REQUESTER_FINAL_ATTACHMENT_KEY,
  () => ({ byOwner: new Map() }),
  (value) => value.byOwner.clear(),
);

function ownerKey(requesterAgentId: string, requesterSessionKey: string): string {
  return `${requesterAgentId}\u0000${requesterSessionKey}`;
}

function getCurrentAttachment(
  params: RequesterFinalAttachmentOwner &
    Partial<RequesterFinalAttachmentBatch> & {
      requesterSessionId?: string;
    },
): RequesterFinalAttachment | undefined {
  const key = ownerKey(params.requesterAgentId, params.requesterSessionKey);
  const attachment = state.byOwner.get(key);
  if (!attachment) {
    return undefined;
  }
  if (
    attachment.expiresAt <= Date.now() ||
    attachment.lifecycleGeneration !== getAgentEventLifecycleGeneration()
  ) {
    state.byOwner.delete(key);
    return undefined;
  }
  const batch = attachment.batch;
  if (
    (params.requesterSessionId !== undefined &&
      attachment.requesterSessionId !== params.requesterSessionId) ||
    (params.batchRunIds !== undefined &&
      (!batch ||
        params.batchRunIds.length === 0 ||
        params.batchRunIds.some((runId) => !batch.pendingRunIds.has(runId)))) ||
    (params.rearmGeneration !== undefined && batch?.rearmGeneration !== params.rearmGeneration)
  ) {
    return undefined;
  }
  return attachment;
}

export function registerRequesterFinalAttachment(
  params: RequesterFinalAttachmentOwner & {
    requesterSessionId: string;
    requesterTurnRunId: string;
    lifecycleGeneration: string;
    timeoutMs: number;
    append: RequesterFinalAttachment["append"];
  },
): {
  releaseProvisional: () => void;
  revoke: () => void;
} {
  const key = ownerKey(params.requesterAgentId, params.requesterSessionKey);
  const attachment: RequesterFinalAttachment = {
    requesterSessionId: params.requesterSessionId,
    requesterTurnRunId: params.requesterTurnRunId,
    lifecycleGeneration: params.lifecycleGeneration,
    expiresAt: Date.now() + Math.min(params.timeoutMs, REQUESTER_FINAL_ATTACHMENT_MAX_TTL_MS),
    append: params.append,
  };
  state.byOwner.set(key, attachment);
  const deleteIfCurrent = (requireProvisional: boolean) => {
    const current = state.byOwner.get(key);
    if (current === attachment && (!requireProvisional || !current.batch)) {
      state.byOwner.delete(key);
    }
  };
  return {
    releaseProvisional: () => deleteIfCurrent(true),
    revoke: () => deleteIfCurrent(false),
  };
}

export function promoteRequesterFinalAttachment(
  params: RequesterFinalAttachmentOwner &
    RequesterFinalAttachmentBatch & {
      requesterTurnRunId: string;
    },
): boolean {
  const attachment = getCurrentAttachment({
    requesterAgentId: params.requesterAgentId,
    requesterSessionKey: params.requesterSessionKey,
  });
  if (!attachment || attachment.requesterTurnRunId !== params.requesterTurnRunId) {
    return false;
  }
  attachment.batch = {
    pendingRunIds: new Set(params.batchRunIds),
    rearmGeneration: params.rearmGeneration,
  };
  return true;
}

export function transferRequesterFinalAttachment(
  params: RequesterFinalAttachmentOwner &
    RequesterFinalAttachmentBatch & {
      requesterSessionId: string;
      requesterTurnRunId: string;
    },
): boolean {
  const attachment = getCurrentAttachment(params);
  if (!attachment) {
    return false;
  }
  // Keep this batch until its successor either finishes or durably promotes the next one.
  attachment.requesterTurnRunId = params.requesterTurnRunId;
  return true;
}

/** Consume only an admitted, settled partition of the current yield batch. */
export function finalizeRequesterFinalAttachment(params: {
  requesterAgentId?: string;
  requesterSessionKey: string;
  requesterSessionId?: string;
  batchRunIds: readonly string[];
  rearmGeneration?: number;
  requesterYieldBatch?: boolean;
  pause: boolean;
  delivered?: boolean;
  finalAssistantVisibleText?: string;
}): void {
  const { requesterAgentId, rearmGeneration } = params;
  if (
    params.pause ||
    !requesterAgentId ||
    params.requesterYieldBatch !== true ||
    rearmGeneration === undefined
  ) {
    return;
  }
  const attachment = getCurrentAttachment({
    requesterAgentId,
    requesterSessionKey: params.requesterSessionKey,
    requesterSessionId: params.requesterSessionId,
    batchRunIds: params.batchRunIds,
    rearmGeneration,
  });
  if (!attachment?.batch) {
    return;
  }
  // Consume only this partition before provider I/O; failed siblings cannot erase its final.
  for (const runId of params.batchRunIds) {
    attachment.batch.pendingRunIds.delete(runId);
  }
  const hasPendingSiblings = attachment.batch.pendingRunIds.size > 0;
  if (!hasPendingSiblings) {
    state.byOwner.delete(ownerKey(requesterAgentId, params.requesterSessionKey));
  }
  const text = params.finalAssistantVisibleText?.trim();
  if (!params.delivered || !params.requesterSessionId || !text) {
    return;
  }
  try {
    if (hasPendingSiblings) {
      attachment.append(text, true);
    } else {
      attachment.append(text);
    }
  } catch {
    // A failed append still consumes this partition.
  }
}

registerAgentEventLifecycleRotationHandler("requester-final-attachments", () => {
  state.byOwner.clear();
});
