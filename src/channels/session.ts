import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { recordMessagesAwaitingSession } from "../sessions/history-awaiting-session.js";
import { normalizeSessionKeyPreservingOpaquePeerIds } from "../sessions/session-key-utils.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import type { InboundLastRouteUpdate, RecordInboundSession } from "./session.types.js";

const loadInboundSessionRuntime = createLazyRuntimeModule(
  () => import("../config/sessions/inbound.runtime.js"),
);

/** Main session key whose route this turn must keep because the sender is not the pinned owner. */
export function resolvePinnedMainDmRouteSessionKey(
  update: InboundLastRouteUpdate | undefined,
): string | undefined {
  const pin = update?.mainDmOwnerPin;
  if (!pin) {
    return undefined;
  }
  const owner = normalizeLowercaseStringOrEmpty(pin.ownerRecipient);
  const sender = normalizeLowercaseStringOrEmpty(pin.senderRecipient);
  if (!owner || !sender || owner === sender) {
    return undefined;
  }
  return normalizeSessionKeyPreservingOpaquePeerIds(update.sessionKey);
}

export async function recordInboundSession(
  params: Parameters<RecordInboundSession>[0],
): Promise<void> {
  const { storePath, sessionKey, ctx, groupResolution, createIfMissing } = params;
  const canonicalSessionKey = normalizeSessionKeyPreservingOpaquePeerIds(sessionKey);
  const update = params.updateLastRoute;
  const pinnedSessionKey = resolvePinnedMainDmRouteSessionKey(update);
  const runtime = await loadInboundSessionRuntime();
  const write = runtime.recordInboundSessionMeta(
    {
      storePath,
      sessionKey: canonicalSessionKey,
      ctx,
      groupResolution,
      createIfMissing,
      assertCommitAllowed: params.assertAuthority,
    },
    { keepDeliveryRoute: pinnedSessionKey === canonicalSessionKey },
  );
  const metaTask = write.catch(async (err: unknown) => {
    try {
      await Promise.resolve(params.onRecordError(err));
    } catch {}
  });
  params.trackSessionMetaTask?.(metaTask);
  await write.catch(async (err: unknown) => {
    const { AgentDatabaseAdmissionError } = await import("../state/agent-database-admission.js");
    if (
      err instanceof AgentDatabaseAdmissionError &&
      err.refusal.code === "agent-database-inspection-pending"
    ) {
      throw err;
    }
  });
  await recordMessagesAwaitingSession(canonicalSessionKey);

  if (!update) {
    return;
  }
  const pin = update.mainDmOwnerPin;
  if (pinnedSessionKey && pin) {
    pin.onSkip?.({ ownerRecipient: pin.ownerRecipient, senderRecipient: pin.senderRecipient });
    return;
  }
  const targetSessionKey = normalizeSessionKeyPreservingOpaquePeerIds(update.sessionKey);
  await runtime.updateSessionLastRoute({
    storePath,
    sessionKey: targetSessionKey,
    route: update.route,
    deliveryContext: {
      channel: update.channel,
      to: update.to,
      accountId: update.accountId,
      threadId: update.threadId,
    },
    ctx: targetSessionKey === canonicalSessionKey ? ctx : undefined,
    groupResolution,
    createIfMissing,
    workerGuard: { assertMutationAllowed: params.assertAuthority },
  });
}
