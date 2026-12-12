import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  type HumanMention,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveSessionWorkStartError } from "../../config/sessions.js";
import {
  SESSION_LIFECYCLE_CHANGED_ERROR_REASON,
  SessionWorkStartChangedError,
} from "../../config/sessions/lifecycle.js";
import type { SessionTranscriptTurnPersistOptions } from "../../config/sessions/session-accessor.js";
import { retainPreparedSessionEntryPredicate } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { captureSessionEntryView } from "../../config/sessions/session-entry-view.js";
import { sameSessionTranscriptStorePath } from "../../config/sessions/transcript-store-identity.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import {
  beginSessionEffect,
  captureSessionTarget,
} from "../../sessions/session-controller.lifecycle.js";
import {
  projectChatDisplayMessage,
  resolveEffectiveChatHistoryMaxChars,
} from "../chat-display-projection.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { findCanonicalStoreMatch } from "../session-utils-store-selection.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import { loadIncognitoGatewaySessionEntryReadOnly } from "../session-utils.js";
import { formatForLog } from "../ws-log.js";
import {
  resolveGlobalAwareNodeChatDeliveryKeys,
  sendGlobalAwareNodeChatPayload,
} from "./chat-broadcast.js";
import { appendInjectedAssistantMessageToTranscript } from "./chat-transcript-inject.js";
import type { GatewayRequestContext } from "./types.js";

export type GatewayAssistantInjection = {
  sessionKey: string;
  agentId?: string;
  /** Optional caller-observed physical session and logical lifecycle fences. */
  sessionId?: string;
  expectedLifecycleRevision?: string | null;
  /** Internal producer's physical conversation; never accepted from chat.inject wire params. */
  expectedTarget?: {
    agentId: string;
    storePath: string;
    sessionId: string;
    lifecycleRevision?: string;
  };
  message: string;
  /** Trusted in-process display content; never accepted from chat.inject wire params. */
  content?: Array<Record<string, unknown>>;
  label?: string;
  idempotencyKey?: string;
  humanMentions?: readonly HumanMention[];
  notificationHash?: string;
  /** Keep host-authored text as written instead of parsing model delivery directives. */
  literal?: true;
  onMessageCommitted?: SessionTranscriptTurnPersistOptions["onMessageCommitted"];
};

export type GatewayAssistantInjectionContext = Pick<
  GatewayRequestContext,
  "getRuntimeConfig" | "broadcast" | "nodeSendToSession"
>;

/** Append and publish one Gateway-authored assistant message in an existing session. */
export async function injectGatewayAssistantMessage(
  context: GatewayAssistantInjectionContext,
  params: GatewayAssistantInjection,
  sessionMutationCommitGuard?: () => void,
): Promise<Result<{ messageId: string; replayed?: true }, ErrorShape>> {
  const rawSessionKey = params.sessionKey;
  const hasFence = params.sessionId !== undefined || params.expectedLifecycleRevision !== undefined;
  const changedError = () =>
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      `Session "${rawSessionKey}" changed. Re-read the session before choosing where to inject.`,
      { details: { reason: SESSION_LIFECYCLE_CHANGED_ERROR_REASON } },
    );
  const agentIdOverride = normalizeOptionalString(params.agentId);
  const cfg = context.getRuntimeConfig();
  const requestedAgent = resolveRequestedSessionAgentId(cfg, rawSessionKey, agentIdOverride);
  if (!requestedAgent.ok) {
    return err(requestedAgent.error);
  }
  const sessionLoadOptions = { agentId: requestedAgent.agentId };
  let retained: ReturnType<typeof retainPreparedSessionEntryPredicate> | undefined;
  const {
    agentId,
    storePath,
    readSource,
    entry,
    canonicalKey: sessionKey,
  } = isIncognitoSessionKey(rawSessionKey)
    ? loadIncognitoGatewaySessionEntryReadOnly(rawSessionKey, sessionLoadOptions, cfg)
    : await loadGatewaySessionEntryReadOnlyInWorker({
        excludeInternalEffects: true,
        cfg,
        key: rawSessionKey,
        ...sessionLoadOptions,
        onSelected: (target) => {
          retained?.release();
          const selected = findCanonicalStoreMatch(target.store, target.storeKeys)?.entry;
          if (typeof target.capturedReadSource?.databaseIdentity === "string") {
            retained = retainPreparedSessionEntryPredicate({
              databaseIdentity: `file:${target.capturedReadSource.databaseIdentity}`,
              sessionKey: target.canonicalKey,
              entry: selected,
              matches: (_before, after) =>
                after?.sessionId === selected?.sessionId &&
                (params.expectedLifecycleRevision === undefined ||
                  after?.lifecycleRevision === selected?.lifecycleRevision),
            });
          }
        },
      }).catch((error: unknown) => {
        retained?.release();
        throw error;
      });
  const sessionId = entry?.sessionId;
  const expected = params.expectedTarget;
  if (
    expected &&
    (agentId !== expected.agentId ||
      !captureSessionEntryView(expected, ["sessionId", "lifecycleRevision"]).matches(entry) ||
      !sameSessionTranscriptStorePath(readSource?.path ?? storePath, expected.storePath))
  ) {
    retained?.release();
    return err(errorShape(ErrorCodes.INVALID_REQUEST, "session changed"));
  }
  if (
    (params.sessionId !== undefined && params.sessionId !== sessionId) ||
    (params.expectedLifecycleRevision !== undefined &&
      params.expectedLifecycleRevision !== (entry?.lifecycleRevision ?? null))
  ) {
    retained?.release();
    return err(changedError());
  }
  if (!sessionId || !storePath) {
    retained?.release();
    return err(errorShape(ErrorCodes.INVALID_REQUEST, "session not found"));
  }

  let appended: Awaited<ReturnType<typeof appendInjectedAssistantMessageToTranscript>>;
  try {
    const admission = await beginSessionEffect({
      agentId,
      target: captureSessionTarget({
        storeScope: storePath,
        physicalStorePath: readSource?.path,
        sessionKey,
        agentId,
        incarnation: sessionId,
      }),
      storeWriterIdentities: [sessionKey],
      assertAllowed: () => {
        sessionMutationCommitGuard?.();
        const current = retained?.readCurrent();
        if (retained && !current) {
          if (hasFence) {
            throw new SessionWorkStartChangedError();
          }
          throw new Error(`Session "${sessionKey}" changed while starting work. Retry.`);
        }
        const latestEntry = isIncognitoSessionKey(sessionKey)
          ? loadIncognitoGatewaySessionEntryReadOnly(rawSessionKey, sessionLoadOptions).entry
          : (current?.entry ?? entry);
        if (
          latestEntry?.sessionId !== sessionId ||
          (params.expectedLifecycleRevision !== undefined &&
            (latestEntry?.lifecycleRevision ?? null) !== params.expectedLifecycleRevision)
        ) {
          if (hasFence) {
            throw new SessionWorkStartChangedError();
          }
          throw new Error(`Session "${sessionKey}" changed while starting work. Retry.`);
        }
        const archivedError = resolveSessionWorkStartError(sessionKey, latestEntry);
        if (archivedError) {
          throw new Error(archivedError);
        }
      },
    });
    try {
      appended = await admission.run(async () => {
        sessionMutationCommitGuard?.();
        return await appendInjectedAssistantMessageToTranscript({
          sessionKey,
          message: params.message,
          content: params.content,
          label: params.label,
          idempotencyKey: params.idempotencyKey,
          humanMentions: params.humanMentions,
          notificationHash: params.notificationHash,
          ...(params.literal ? { literal: true as const } : {}),
          // Authority can end while the write waits for its target or queue.
          ...(sessionMutationCommitGuard ? { assertCurrent: sessionMutationCommitGuard } : {}),
          onMessageCommitted: params.onMessageCommitted,
          sessionId,
          ...(hasFence ? { expectedSessionId: sessionId } : {}),
          ...(params.expectedLifecycleRevision !== undefined
            ? { expectedLifecycleRevision: params.expectedLifecycleRevision }
            : {}),
          storePath,
          agentId,
          config: cfg,
        });
      });
    } finally {
      admission.release();
    }
  } catch (error) {
    if (hasFence && error instanceof SessionWorkStartChangedError) {
      return err(changedError());
    }
    return err(errorShape(ErrorCodes.INVALID_REQUEST, formatForLog(error)));
  } finally {
    retained?.release();
  }
  if (!appended.ok || !appended.messageId || !appended.message) {
    if (hasFence && appended.error === "session-rebound") {
      return err(changedError());
    }
    return err(
      errorShape(
        ErrorCodes.UNAVAILABLE,
        `failed to write chat history: ${appended.error ?? "unknown error"}`,
      ),
    );
  }
  if (appended.replayed) {
    // The original append already published this message.
    return ok({ messageId: appended.messageId, replayed: true });
  }

  const message = projectChatDisplayMessage(appended.message, {
    maxChars: resolveEffectiveChatHistoryMaxChars(),
  });
  const chatPayload = {
    runId: `inject-${appended.messageId}`,
    sessionKey,
    ...(agentId ? { agentId } : {}),
    seq: 0,
    state: "final" as const,
    message,
  };
  context.broadcast("chat", chatPayload, {
    sessionKeys: resolveGlobalAwareNodeChatDeliveryKeys({ cfg, sessionKey, agentId }),
  });
  sendGlobalAwareNodeChatPayload({
    context,
    sessionKey,
    agentId,
    event: "chat",
    payload: chatPayload,
  });

  return ok({ messageId: appended.messageId });
}
