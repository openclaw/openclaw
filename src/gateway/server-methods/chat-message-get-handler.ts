import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_IDS,
  isControlUiClient,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { validateChatMessageGetParams } from "../../../packages/gateway-protocol/src/index.js";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { getCliSessionBinding } from "../../config/sessions/cli-session-binding.js";
import { readSessionPendingInput } from "../../config/sessions/session-accessor.js";
import { isPendingInputVisibleToProfile } from "../../config/sessions/session-pending-input-audience.js";
import { readSessionTranscriptAnchorsAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { sameTranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import { jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { createChannelMentionProjector } from "../chat-display-projection.channel-mentions.js";
import { prepareForwardedMessageCronJobNameResolver } from "../chat-display-projection.cron.js";
import {
  augmentChatHistoryWithCanvasBlocks,
  projectChatDisplayMessage,
} from "../chat-display-projection.js";
import { resolveCurrentUserProfileDisplay } from "../current-user-profile-display.js";
import { projectOperatorModelRead } from "../operator-model-presentation.js";
import { MAX_PAYLOAD_BYTES } from "../payload-limits.js";
import { readPreparedSessionRows } from "../session-row-prepared-read.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { resolveIncognitoSessionStoreKey } from "../session-store-key.js";
import { readSessionMessageByIdAsync } from "../session-transcript-readers.js";
import { resolveSessionModelRef } from "../session-utils.js";
import { readChatHistoryMessageById } from "./chat-history-pages.js";
import { prepareChatHistorySessionRead } from "./chat-history-session-read.js";
import { prepareChatMessageRecovery } from "./chat-message-recovery.js";
import { projectPendingInputMessage } from "./chat-pending-inputs.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

export const chatMessageGetHandlers: GatewayRequestHandlers = {
  "chat.message.get": defineValidatedGatewayHandler(
    "chat.message.get",
    validateChatMessageGetParams,
    async ({ params, respond, context, client, sessionMutationAuthorization, signal }) => {
      const { sessionKey, messageId, maxChars, sessionId: requestedSessionId } = params;
      const includePluginSteering = isControlUiClient(client?.connect.client);
      const agentIdOverride = normalizeOptionalString(params.agentId);
      const selection = await prepareChatHistorySessionRead({
        context,
        client,
        respond,
        sessionMutationAuthorization,
        signal,
        method: "chat.message.get",
        sessionKey,
        agentIdOverride,
        requestedSessionId,
      });
      if (!selection) {
        return;
      }
      try {
        const { selectedSession, entry, readCurrentSharing } = selection;
        const { cfg, agentId: sessionAgentId, storePath, canonicalKey } = selectedSession;
        const sessionId = requestedSessionId ?? entry?.sessionId;
        const historyEntry =
          requestedSessionId && requestedSessionId !== entry?.sessionId ? undefined : entry;
        const withCurrentSession = <T>(consume: () => T) =>
          selection.readRows((read) => {
            signal?.throwIfAborted();
            return readCurrentSharing(read) ? consume() : undefined;
          });
        const respondNotFound = () => respond(true, { ok: false, unavailableReason: "not_found" });
        const respondMessage = (message: unknown, applyModelPolicy = false) => {
          if (!message) {
            respond(true, { ok: false, unavailableReason: "not_visible" });
            return;
          }
          respond(
            true,
            jsonUtf8Bytes(message) > MAX_PAYLOAD_BYTES - 1024
              ? { ok: false, unavailableReason: "oversized" }
              : applyModelPolicy
                ? projectOperatorModelRead(
                    { context, client, agentId: sessionAgentId },
                    { ok: true, message },
                  )
                : { ok: true, message },
          );
        };
        if (!sessionId) {
          await withCurrentSession(respondNotFound);
          return;
        }
        const effectiveMaxChars = maxChars ?? Math.min(MAX_PAYLOAD_BYTES, 1_000_000);
        if (messageId.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX)) {
          if (sessionId !== entry?.sessionId) {
            await withCurrentSession(respondNotFound);
            return;
          }
          const pending = await readSessionPendingInput(
            {
              agentId: sessionAgentId,
              sessionKey: canonicalKey,
              sessionId,
              storePath,
            },
            messageId.slice(CHAT_PENDING_INPUT_MESSAGE_PREFIX.length),
          );
          if (!(await withCurrentSession(() => true))) {
            return;
          }
          if (
            !pending ||
            !isPendingInputVisibleToProfile(pending, client?.authenticatedUserProfile?.profileId)
          ) {
            await withCurrentSession(respondNotFound);
            return;
          }
          const resolveCronJobName = await prepareForwardedMessageCronJobNameResolver(
            [pending.message],
            context.cronStorePath,
          );
          await withCurrentSession(() => {
            const message = projectPendingInputMessage(
              pending,
              effectiveMaxChars,
              undefined,
              resolveCronJobName,
            );
            respondMessage(message);
          });
          return;
        }
        const recoveryRequested =
          client?.connect.client.id === GATEWAY_CLIENT_IDS.CONTROL_UI &&
          Boolean(requestedSessionId);
        const proofScope = {
          agentId: sessionAgentId,
          sessionId,
          sessionKey: canonicalKey,
          storePath,
          sessionEntry: historyEntry,
        };
        const anchorSelection = { entryIds: [messageId], includeWatermark: true };
        const readAnchors = (onRead?: Parameters<typeof readSessionTranscriptAnchorsAsync>[3]) =>
          readSessionTranscriptAnchorsAsync(proofScope, anchorSelection, signal, onRead);
        let initial: Awaited<ReturnType<typeof readAnchors>> | undefined;
        if (
          recoveryRequested &&
          requestedSessionId === entry?.sessionId &&
          !historyEntry?.incognito &&
          !resolveIncognitoSessionStoreKey(cfg, sessionAgentId, canonicalKey) &&
          !getCliSessionBinding(historyEntry, "claude-cli")?.sessionId
        ) {
          initial = await readAnchors().catch(() => {
            signal?.throwIfAborted();
            return undefined;
          });
        }
        const resolved = await readChatHistoryMessageById({
          includePluginSteering,
          entry: historyEntry,
          provider: getCliSessionBinding(historyEntry, "claude-cli")?.sessionId
            ? resolveSessionModelRef(cfg, historyEntry, sessionAgentId, {
                allowPluginNormalization: false,
              })?.provider
            : undefined,
          sessionAgentId,
          sessionId,
          canonicalKey,
          storePath,
          messageId,
          max: 1,
          maxHistoryBytes: MAX_PAYLOAD_BYTES,
          effectiveMaxChars,
          offset: undefined,
        });
        if (!(await withCurrentSession(() => true))) {
          return;
        }
        if (!resolved.found) {
          await withCurrentSession(respondNotFound);
          return;
        }
        if (resolved.oversized) {
          await withCurrentSession(() =>
            respond(true, { ok: false, unavailableReason: "oversized" }),
          );
          return;
        }
        const initialAnchor = initial?.anchors[0];
        let current = false;
        if (initialAnchor && initial?.watermark && typeof resolved.seq === "number") {
          try {
            const checked = await readSessionMessageByIdAsync(
              proofScope,
              messageId,
              {
                currentOnly: true,
                maxBytes: MAX_PAYLOAD_BYTES,
                allowResetArchiveFallback: false,
                historyVisibility: {
                  sessionStartedAt: historyEntry?.sessionStartedAt,
                  requireVisible: true,
                },
              },
              signal,
            );
            current = checked.found && !checked.oversized && checked.seq === resolved.seq;
          } catch {
            signal?.throwIfAborted();
          }
        }
        const resolveCronJobName = await prepareForwardedMessageCronJobNameResolver(
          [resolved.message],
          context.cronStorePath,
        );
        const displayed = asOptionalRecord(
          (
            await createChannelMentionProjector(context, client, canonicalKey).project([
              resolved.message,
            ])
          )[0],
        );
        if (recoveryRequested && !(await selection.readTranscriptOwner())) {
          await withCurrentSession(respondNotFound);
          return;
        }
        const publish = (verifiedCurrent: boolean) => {
          const projectionOptions = {
            includeCommentaryFallbacks: true,
            includePluginSteering,
            maxChars: effectiveMaxChars,
            resolveCurrentUserProfileDisplay,
            resolveCronJobName,
          };
          const projectedMessage = displayed
            ? projectChatDisplayMessage(displayed, projectionOptions)
            : undefined;
          const projected = projectedMessage
            ? augmentChatHistoryWithCanvasBlocks([projectedMessage])[0]
            : undefined;
          const record = asOptionalRecord(projected);
          let message = projected;
          if (recoveryRequested && record && displayed) {
            message = prepareChatMessageRecovery(
              record,
              displayed,
              projectionOptions,
              verifiedCurrent,
            );
          }
          respondMessage(message, true);
        };
        if (current && initialAnchor) {
          if (!(await withCurrentSession(() => true))) {
            return;
          }
          let handled = false;
          try {
            await readAnchors((fresh) => {
              const owner = selection.rowProjection;
              signal?.throwIfAborted();
              if (
                owner.needsEntryPreparation() ||
                owner.needsMembershipPreparation() ||
                resolveIncognitoSessionStoreKey(owner.state.cfg, sessionAgentId, canonicalKey)
              ) {
                return;
              }
              readPreparedSessionRows(
                owner,
                () => getSessionRowProjection(context) === owner,
                selection.queries,
                (read) => {
                  handled = true;
                  if (readCurrentSharing(read)) {
                    publish(
                      sameTranscriptEntryAnchor(initialAnchor, fresh.anchors[0]) &&
                        initial?.watermark?.generation === fresh.watermark?.generation &&
                        initial?.watermark?.maxSeq === fresh.watermark?.maxSeq,
                    );
                  }
                },
              );
            });
          } catch (error) {
            signal?.throwIfAborted();
            if (handled) {
              throw error;
            }
          }
          if (handled) {
            return;
          }
        }
        await withCurrentSession(() => publish(false));
      } finally {
        selection.release();
      }
    },
  ),
};
