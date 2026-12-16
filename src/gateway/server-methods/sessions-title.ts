import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  ErrorCodes,
  errorShape,
  validateSessionsTitlePrepareParams,
  validateSessionsTitleRegenerateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { isAssistantTextContentBlockType } from "../../shared/chat-message-content.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import { stripAssistantInternalScaffolding } from "../../shared/text/assistant-internal-scaffolding.js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import { createChannelMentionProjector } from "../chat-display-projection.channel-mentions.js";
import {
  extractProjectedText,
  userMessageStartsDisplayTurn,
} from "../chat-display-projection.helpers.js";
import {
  prepareDashboardSessionTitle,
  suggestSessionTitleFromHistory,
} from "../dashboard-session-title.js";
import { ModelAccountConnectAuthorityError } from "../model-account-connect-errors.js";
import { authorizeGatewaySessionCreation } from "../operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { prepareSessionCreateModelSelection } from "../session-create-model-selection.js";
import { readChatHistoryPaginationKey } from "../session-history-tail.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import type { TitleMessage } from "../session-title-context.js";
import { resolveAgentIdOrRespondError } from "./agent-id-shared.js";
import { readChatHistoryPage } from "./chat-history-pages.js";
import { prepareChatHistorySessionRead } from "./chat-history-session-read.js";
import { respondError } from "./response.js";
import { resolveRegisteredCatalogCreateTarget } from "./session-catalog.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers } from "./types.js";
import { preparePersonalModelSelection } from "./users-model-account-access.js";
import { defineValidatedGatewayHandler } from "./validation.js";

function titleMessages(messages: unknown[]): TitleMessage[] {
  return messages.flatMap<TitleMessage>((value) => {
    const message = asOptionalRecord(value);
    if (
      !message ||
      (message.role !== "user" && message.role !== "assistant") ||
      (message.role === "user" && !userMessageStartsDisplayTurn(message)) ||
      asOptionalRecord(message.provenance)?.kind === "internal_system" ||
      isTranscriptOnlyOpenClawAssistantMessage(message)
    ) {
      return [];
    }
    const content = message.content ?? message.text;
    const raw = extractProjectedText(
      Array.isArray(content)
        ? content.filter((block) => isAssistantTextContentBlockType(asOptionalRecord(block)?.type))
        : content,
    );
    const text = (
      message.role === "assistant" ? stripAssistantInternalScaffolding(raw) : raw
    ).trim();
    return text ? [{ role: message.role, text }] : [];
  });
}

export const sessionTitleHandlers: GatewayRequestHandlers = {
  "sessions.title.regenerate": defineValidatedGatewayHandler(
    "sessions.title.regenerate",
    validateSessionsTitleRegenerateParams,
    async (options) => {
      const {
        params: { key },
        respond,
        context,
        client,
        signal,
        sessionMutationAuthorization,
      } = options;
      const requestAuthority = readGatewayRequestMutationAuthority(options);
      const selection = await prepareChatHistorySessionRead({
        context,
        client,
        respond,
        signal,
        sessionMutationAuthorization,
        method: "sessions.title.regenerate",
        sessionKey: key,
        agentIdOverride: options.params.agentId,
      });
      if (!selection) {
        return;
      }
      let operator: Awaited<ReturnType<typeof prepareGatewayOperatorRunAuthority>>;
      try {
        const { entry, selectedSession, readCurrentSharing } = selection;
        const { cfg, agentId, storePath, canonicalKey } = selectedSession;
        if (!entry || entry.incognito || isIncognitoSessionKey(canonicalKey)) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "Select a current, non-incognito session to suggest a title.",
          );
          return;
        }
        const assertCurrent = () => {
          requestAuthority.assertCurrent();
          sessionMutationAuthorization?.assertCurrent();
        };
        assertCurrent();
        const projector = createChannelMentionProjector(context, client, canonicalKey);
        const readPage = (max: number, offset?: number) =>
          readChatHistoryPage(
            {
              entry,
              sessionId: entry.sessionId,
              storePath,
              sessionAgentId: agentId,
              canonicalKey,
              provider: undefined,
              max,
              maxHistoryBytes: 1_000_000,
              responseHistoryBytes: 1_000_000,
              effectiveMaxChars: 8_000,
              toolResultMaxChars: 0,
              offset,
              messageId: undefined,
            },
            signal,
            projector,
          );
        const maxMessages = 500;
        const history = await readPage(maxMessages);
        assertCurrent();
        const messages = titleMessages(history.messages);
        const page = history.pagination;
        if (
          page &&
          (history.anchor?.hasOlder ||
            page.totalMessages > page.rawPageMessages ||
            history.messages.length === maxMessages)
        ) {
          const recent = new Set(history.messages.map(readChatHistoryPaginationKey));
          const opening: TitleMessage[] = [];
          const firstRecent = readChatHistoryPaginationKey(history.messages[0]);
          const scanLimit = Math.min(maxMessages, page.totalMessages);
          let scanned = 0;
          while (scanned < scanLimit && opening.length < 2) {
            const count = Math.min(64, scanLimit - scanned);
            scanned += count;
            const chunk = await readPage(count, page.totalMessages - scanned);
            assertCurrent();
            if (chunk.windowReset || chunk.pagination?.totalMessages !== page.totalMessages) {
              respondError(
                respond,
                ErrorCodes.UNAVAILABLE,
                "The conversation changed. Try regenerating the title again.",
              );
              return;
            }
            const earlier = chunk.messages.filter((message) => {
              const messageKey = readChatHistoryPaginationKey(message);
              if (!messageKey) {
                return true;
              }
              if (recent.has(messageKey)) {
                return false;
              }
              recent.add(messageKey);
              return true;
            });
            opening.push(...titleMessages(earlier).filter((message) => message.role === "user"));
            if (
              firstRecent &&
              chunk.messages.some(
                (message) => readChatHistoryPaginationKey(message) === firstRecent,
              )
            ) {
              break;
            }
          }
          messages.unshift(...opening);
        }
        if (!messages.some((message) => message.role === "user")) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "Send a message before regenerating the title, or choose Rename to enter one yourself.",
          );
          return;
        }
        operator = await prepareGatewayOperatorRunAuthority({
          client,
          context,
          hasCurrentClientAuthority: options.hasCurrentClientAuthority,
          invocationAuthority: { assertCurrent, signal },
        });
        if (!(await selection.readRows(readCurrentSharing))) {
          return;
        }
        assertCurrent();
        const suggestion = await suggestSessionTitleFromHistory({
          cfg,
          agentId,
          entry,
          messages,
          abortSignal: signal,
          assertCurrent,
          operatorAuthority: operator?.authority,
        });
        await selection.readRows((read) => {
          if (!readCurrentSharing(read)) {
            return;
          }
          assertCurrent();
          if (!suggestion) {
            respondError(
              respond,
              ErrorCodes.UNAVAILABLE,
              "Couldn’t generate a title. Try again or choose Rename to enter one yourself.",
            );
            return;
          }
          respond(true, suggestion);
        });
      } finally {
        operator?.release();
        selection.release();
      }
    },
  ),
  "sessions.title.prepare": defineValidatedGatewayHandler(
    "sessions.title.prepare",
    validateSessionsTitlePrepareParams,
    async (options) => {
      const { params, respond, context, client, signal, hasCurrentClientAuthority } = options;
      const requestAuthority = readGatewayRequestMutationAuthority(options);
      const request = { ...params };
      const getCurrentConfig = context.getRuntimeConfig;
      const cfg = getCurrentConfig();
      const agent = resolveAgentIdOrRespondError({
        rawAgentId: request.agentId,
        respond,
        cfg,
      });
      if (!agent) {
        return;
      }
      const creationError = authorizeGatewaySessionCreation({
        cfg,
        client,
        agentId: agent.agentId,
      });
      if (creationError) {
        respond(false, undefined, creationError);
        return;
      }
      if (request.model && request.catalogId) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "sessions.title.prepare catalogId cannot include model",
          ),
        );
        return;
      }
      if (request.incognito || !request.message.trim()) {
        respond(true, { title: null });
        return;
      }
      const catalog = request.catalogId
        ? resolveRegisteredCatalogCreateTarget(request.catalogId, agent.agentId, cfg)
        : undefined;
      if (catalog && !catalog.ok) {
        respond(true, { title: null });
        return;
      }
      let capturedOperator: Awaited<ReturnType<typeof prepareGatewayOperatorRunAuthority>>;
      try {
        const personalSelection = await preparePersonalModelSelection(
          { client, context, signal },
          request.model,
        );
        const assertCallerCurrent = () => {
          personalSelection?.assertCurrent();
          requestAuthority.assertCurrent();
          const currentCreationError = authorizeGatewaySessionCreation({
            cfg: getCurrentConfig(),
            client,
            agentId: agent.agentId,
          });
          if (currentCreationError) {
            throw new SessionMutationAuthorizationChangedError(currentCreationError);
          }
        };
        capturedOperator = await prepareGatewayOperatorRunAuthority({
          client,
          context,
          hasCurrentClientAuthority,
          invocationAuthority: { assertCurrent: assertCallerCurrent, signal },
        });
        assertCallerCurrent();
        const selection = prepareSessionCreateModelSelection({
          cfg,
          agentId: agent.agentId,
          input: catalog?.target ?? request.model,
          operatorAuthority: capturedOperator?.authority,
        });
        if (!selection.ok) {
          respond(false, undefined, selection.error);
          return;
        }
        const entry = selection.selection;
        if (!entry) {
          respond(true, { title: null });
          return;
        }
        const assertCurrent = () => {
          assertCallerCurrent();
          const error = selection.validate?.();
          if (error) {
            throw new SessionMutationAuthorizationChangedError(error);
          }
        };
        let needsRefinement = false;
        const title = await prepareDashboardSessionTitle({
          onRefinement: (needed) => {
            needsRefinement = needed;
          },
          cfg,
          agentId: agent.agentId,
          entry,
          userMessage: request.message,
          abortSignal: signal,
          assertCurrent,
          operatorAuthority: capturedOperator?.authority,
        });
        assertCurrent();
        respond(true, needsRefinement ? { title, needsRefinement } : { title });
      } catch (error) {
        const failure =
          error instanceof ModelAccountConnectAuthorityError
            ? errorShape(ErrorCodes.FORBIDDEN, error.message)
            : error instanceof SessionMutationAuthorizationChangedError
              ? error.error
              : undefined;
        if (!failure) {
          throw error;
        }
        respond(false, undefined, failure);
      } finally {
        capturedOperator?.release();
      }
    },
  ),
};
