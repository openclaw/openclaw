import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isControlUiClient } from "../../../packages/gateway-protocol/src/client-info.js";
import { validateChatMessageGetParams } from "../../../packages/gateway-protocol/src/index.js";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { getCliSessionBinding } from "../../config/sessions/cli-session-binding.js";
import { readSessionPendingInput } from "../../config/sessions/session-accessor.js";
import { isPendingInputVisibleToProfile } from "../../config/sessions/session-pending-input-audience.js";
import { jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import { createChannelMentionProjector } from "../chat-display-projection.channel-mentions.js";
import { prepareForwardedMessageCronJobNameResolver } from "../chat-display-projection.cron.js";
import {
  augmentChatHistoryWithCanvasBlocks,
  projectChatDisplayMessage,
} from "../chat-display-projection.js";
import { resolveCurrentUserProfileDisplay } from "../current-user-profile-display.js";
import { projectOperatorModelRead } from "../operator-model-presentation.js";
import { MAX_PAYLOAD_BYTES } from "../payload-limits.js";
import { resolveSessionModelRef } from "../session-utils.js";
import { readChatHistoryMessageById } from "./chat-history-pages.js";
import { prepareChatHistorySessionRead } from "./chat-history-session-read.js";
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
        const respondInputMessage = (
          source: unknown,
          displayed: unknown,
          applyModelPolicy = false,
        ) => {
          const original = asOptionalRecord(source);
          const metadata = asOptionalRecord(original?.["__openclaw"]);
          const visible = asOptionalRecord(displayed);
          const inputKey = original?.idempotencyKey ?? metadata?.idempotencyKey;
          const legacyMemoryInput =
            (Array.isArray(metadata?.knowledgeMemorySources) ||
              (typeof inputKey === "string" &&
                inputKey.startsWith(`knowledge:scribe:memory:${canonicalKey}:`))) &&
            (!metadata ||
              (!Object.hasOwn(metadata, "knowledgeMemoryAutomatic") &&
                !Object.hasOwn(metadata, "knowledgeMemoryInstructionsFromInput")));
          if (
            !visible ||
            visible.display === false ||
            (!legacyMemoryInput &&
              (metadata?.knowledgeMemoryAutomatic !== true ||
                metadata.knowledgeMemoryInstructionsFromInput !== true))
          ) {
            respondMessage(displayed, applyModelPolicy);
            return;
          }
          const provenance = asOptionalRecord(original?.provenance);
          const text = extractTextFromChatContent(original?.content, {
            joinWith: "\n",
            normalizeText: (value) => value,
          });
          if (
            original?.role !== "user" ||
            original.excludeFromContext === true ||
            (original.provenance !== undefined && provenance?.kind !== "external_user") ||
            metadata?.truncated === true ||
            !text?.trim()
          ) {
            respondMessage(undefined);
            return;
          }
          if (text.length > effectiveMaxChars) {
            respond(true, { ok: false, unavailableReason: "oversized" });
            return;
          }
          respondMessage({ ...visible, content: [{ type: "text", text }] }, applyModelPolicy);
        };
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
            respondInputMessage(pending.message, message);
          });
          return;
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
        await withCurrentSession(() => {
          const projectedMessage = displayed
            ? projectChatDisplayMessage(displayed, {
                includeCommentaryFallbacks: true,
                includePluginSteering,
                maxChars: effectiveMaxChars,
                resolveCurrentUserProfileDisplay,
                resolveCronJobName,
              })
            : undefined;
          const projected = projectedMessage
            ? augmentChatHistoryWithCanvasBlocks([projectedMessage])[0]
            : undefined;
          respondInputMessage(resolved.message, projected, true);
        });
      } finally {
        selection.release();
      }
    },
  ),
};
