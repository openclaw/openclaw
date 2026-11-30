import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type { ChatPendingInputsPage } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import {
  listSessionPendingInputs,
  type SessionPendingInput,
} from "../../config/sessions/session-accessor.js";
import type { PendingInputHistoryTerminalCheck } from "../../config/sessions/session-pending-input-history.types.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import {
  getRpcSourceForGateway,
  isRpcSourceQueued,
  listRpcSourceEntries,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import { readSessionControllerSteerNow } from "../../sessions/session-controller.steer.js";
import { prepareForwardedMessageCronJobNameResolver } from "../chat-display-projection.cron.js";
import {
  createCurrentUserProfileMessageProjector,
  projectChatDisplayMessage,
} from "../chat-display-projection.js";
import { replaceOversizedChatHistoryMessages } from "../chat-history-budget.js";
import { resolveCurrentUserProfileDisplay } from "../current-user-profile-display.js";
import {
  captureRpcSourceScopeMatcher,
  type SessionRuntimeScope,
} from "../session-runtime-scope.js";
import type { GatewayContextResolver } from "./types.js";

const PENDING_INPUT_DISPLAY_MAX_BYTES = 128 * 1024;
// Correlation is useful for browser UUIDs, but arbitrary external run IDs must
// not turn a bounded display page into an unbounded payload. Never truncate IDs.
const PENDING_INPUT_CORRELATION_MAX_CHARS = 256;

/**
 * The source's controller entry is the chat it runs in. Its captured session id goes
 * stale after a rewind or reset, so membership never compares it.
 */
export function isRpcSourceInChat(
  source: RpcSourceRef,
  chat: { sessionKey: string; agentId?: string },
): boolean {
  const owner = source.input.mailbox.owner;
  const ownerAgentId = owner.target?.agentId;
  return (
    owner.aliases.has(chat.sessionKey) &&
    (!chat.agentId ||
      !ownerAgentId ||
      normalizeAgentId(ownerAgentId) === normalizeAgentId(chat.agentId))
  );
}

/** Capture follow-up queue correlation within the selected Gateway, physical store and chat. */
export function captureQueuedChatInputRunIds(
  scope: SessionRuntimeScope & { sessionKey: string; agentId?: string },
): ReadonlySet<string> {
  const matchesScope = captureRpcSourceScopeMatcher(scope);
  return new Set(
    listRpcSourceEntries().flatMap(([runId, source]) =>
      runId.length > PENDING_INPUT_CORRELATION_MAX_CHARS ||
      !matchesScope(source) ||
      !isRpcSourceInChat(source, scope) ||
      !isRpcSourceQueued(source) ||
      source.input.phase !== "waiting" ||
      source.input.injection !== undefined
        ? []
        : [runId],
    ),
  );
}

export function projectPendingInputMessage(
  input: SessionPendingInput,
  maxChars: number,
  projectProfile = createCurrentUserProfileMessageProjector(resolveCurrentUserProfileDisplay),
  resolveCronJobName?: (jobId: string) => string | undefined,
) {
  if (input.state === "cancelled" && input.message.display === false) {
    // Retire retained client copies without returning a withdrawn prompt's content.
    return {
      role: "user",
      content: [],
      display: false,
      timestamp: input.acceptedAt,
      __openclaw: { id: `${CHAT_PENDING_INPUT_MESSAGE_PREFIX}${input.id}` },
    };
  }
  const projected = projectChatDisplayMessage(input.message, { maxChars, resolveCronJobName });
  const message = projected ? projectProfile(projected) : undefined;
  if (!message) {
    return undefined;
  }
  const metadata = { ...asOptionalRecord(message["__openclaw"]) };
  delete metadata.idempotencyKey;
  delete metadata.runId;
  return {
    ...message,
    timestamp: input.acceptedAt,
    idempotencyKey: undefined,
    __openclaw: { ...metadata, id: `${CHAT_PENDING_INPUT_MESSAGE_PREFIX}${input.id}` },
  };
}

export async function readChatPendingInputs(
  scope: Parameters<typeof listSessionPendingInputs>[0],
  options: {
    before?: number;
    limit: number;
    maxChars: number;
    queuedRunIds?: ReadonlySet<string>;
    includeQueueObservation?: boolean;
    observeTerminalCheck?: (matchesTerminal: PendingInputHistoryTerminalCheck) => void;
    cronStorePath?: string;
    resolveGatewayContext?: GatewayContextResolver;
    physicalPaths?: SessionRuntimeScope["physicalPaths"];
    audience?: import("../../config/sessions/session-pending-input-audience.js").PendingInputAudience;
  },
): Promise<ChatPendingInputsPage> {
  let hasQueuedInput: boolean | undefined;
  const page = await listSessionPendingInputs(scope, {
    before: options.before,
    limit: Math.min(options.limit, 20),
    audience: options.audience,
    observeQueue:
      options.includeQueueObservation || options.observeTerminalCheck
        ? (queued, matchesTerminal) => {
            hasQueuedInput = queued;
            options.observeTerminalCheck?.(matchesTerminal);
          }
        : undefined,
  });
  const resolveCronJobName = await prepareForwardedMessageCronJobNameResolver(
    page.items.map((input) => input.message),
    options.cronStorePath,
  );
  const projectProfile = createCurrentUserProfileMessageProjector(resolveCurrentUserProfileDisplay);
  const matchesScope =
    scope.storePath &&
    captureRpcSourceScopeMatcher({
      storePath: scope.storePath,
      physicalPaths: options.physicalPaths,
      resolveGatewayContext: options.resolveGatewayContext,
    });
  const hiddenQueuedRunIds = new Set<string>();
  const visible = page.items.flatMap((input) => {
    const message = projectPendingInputMessage(
      input,
      options.maxChars,
      projectProfile,
      resolveCronJobName,
    );
    if (!message) {
      if (input.state === "queued" && options.queuedRunIds?.has(input.runId)) {
        hiddenQueuedRunIds.add(input.runId);
      }
      return [];
    }
    return [{ input, message }];
  });
  const messages = replaceOversizedChatHistoryMessages({
    messages: visible.map(({ message }) => message),
    maxSingleMessageBytes: Math.floor(
      PENDING_INPUT_DISPLAY_MAX_BYTES / Math.max(page.items.length, 1),
    ),
  }).messages;
  return {
    ...page,
    ...(options.includeQueueObservation && hasQueuedInput !== undefined ? { hasQueuedInput } : {}),
    ...(options.queuedRunIds
      ? { queuedCount: Math.max(0, options.queuedRunIds.size - hiddenQueuedRunIds.size) }
      : {}),
    items: visible.map(({ input: item }, index) => {
      const display: ChatPendingInputsPage["items"][number] = {
        id: item.id,
        acceptedAt: item.acceptedAt,
        state: item.state,
        message: messages[index],
      };
      if (item.endCause) {
        display.endCause = item.endCause;
      }
      if (item.runId.length <= PENDING_INPUT_CORRELATION_MAX_CHARS) {
        display.runId = item.runId;
        if (item.state === "queued" && options.queuedRunIds?.has(item.runId)) {
          display.queued = true;
        }
        const source =
          item.state === "queued" &&
          matchesScope &&
          getRpcSourceForGateway(item.runId, options.resolveGatewayContext);
        if (source && matchesScope(source) && isRpcSourceInChat(source, scope)) {
          display.steerNow = readSessionControllerSteerNow(source.input);
        }
      }
      return display;
    }),
  };
}
