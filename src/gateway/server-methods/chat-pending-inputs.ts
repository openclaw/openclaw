import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type { ChatPendingInputsPage } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import {
  listSessionPendingInputs,
  type SessionPendingInput,
} from "../../config/sessions/session-accessor.js";
import type { PendingInputHistoryTerminalCheck } from "../../config/sessions/session-pending-input-history.types.js";
import { readAutomationDisplayState } from "../../infra/agent-run-registry.automation.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { isExecCompletionInputProvenance } from "../../sessions/input-provenance.js";
import { isSessionControllerSourceQueued } from "../../sessions/session-controller.mailbox-source.js";
import { getExistingSessionControllerMailbox } from "../../sessions/session-controller.mailbox.js";
import {
  getRpcSourceForGateway,
  isRpcSourceQueued,
  listRpcSourceEntriesForTarget,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import {
  getOperationBackendRunIds,
  isSessionControllerInputBehindStuckRun,
} from "../../sessions/session-controller.state.js";
import { readSessionControllerSteerNow } from "../../sessions/session-controller.steer.js";
import { readRunUserTurnRunId } from "../../sessions/user-turn-transcript.metadata.js";
import { prepareForwardedMessageCronJobNameResolver } from "../chat-display-projection.cron.js";
import {
  createCurrentUserProfileMessageProjector,
  projectChatDisplayMessage,
} from "../chat-display-projection.js";
import { replaceOversizedChatHistoryMessages } from "../chat-history-budget.js";
import { resolveCurrentUserProfileDisplay } from "../current-user-profile-display.js";
import {
  captureGatewayScopeMatcher,
  captureRuntimeSessionTarget,
  type SessionRuntimeScope,
} from "../session-runtime-scope.js";
import type { GatewayContextResolver } from "./types.js";

const PENDING_INPUT_DISPLAY_MAX_BYTES = 128 * 1024;
const PENDING_INPUT_CORRELATION_MAX_CHARS = 256;

function isWaitingChatInput(source: RpcSourceRef): boolean {
  return isRpcSourceQueued(source) && source.input.phase === "waiting" && !source.input.injection;
}

function isQueuedChatInput(source: RpcSourceRef): boolean {
  if (source.input.paused) {
    return isRpcSourceQueued(source);
  }
  return isWaitingChatInput(source) && source.input.steer?.requestedAtSequence === undefined;
}

function waitingForOwner(source: RpcSourceRef) {
  const active = source.input.mailbox.owner.active;
  if (active && !active.result) {
    for (const runId of getOperationBackendRunIds(active) ?? []) {
      if (readAutomationDisplayState(runId) !== "ordinary") {
        return "automation";
      }
      const owner = getAgentRunContext(runId);
      if (owner?.isControlUiVisible === false && owner.projectSessionMessages === false) {
        return "background";
      }
    }
  }
  return undefined;
}

function heldSendRunIds(
  target: ReturnType<typeof captureRuntimeSessionTarget>,
  resolveGatewayContext: GatewayContextResolver | undefined,
) {
  const matchesGateway = captureGatewayScopeMatcher(resolveGatewayContext);
  const mailbox = getExistingSessionControllerMailbox(target.sessionKey, target);
  return new Set(
    mailbox?.entries
      .filter(
        (input) =>
          input.sentByChat &&
          input.paused &&
          isSessionControllerSourceQueued(input) &&
          matchesGateway(input),
      )
      .flatMap((input) => readRunUserTurnRunId(input.sourceTurnId) ?? []),
  );
}

export function captureQueuedChatInputRunIds(
  scope: SessionRuntimeScope & { sessionKey: string; agentId?: string },
): ReadonlySet<string> {
  const matchesGateway = captureGatewayScopeMatcher(scope.resolveGatewayContext);
  const target = captureRuntimeSessionTarget(scope, scope);
  return new Set([
    ...heldSendRunIds(target, scope.resolveGatewayContext),
    ...listRpcSourceEntriesForTarget(target).flatMap(([runId, source]) =>
      runId.length > PENDING_INPUT_CORRELATION_MAX_CHARS ||
      !matchesGateway(source.input) ||
      !isQueuedChatInput(source)
        ? []
        : [runId],
    ),
  ]);
}

function isHeldCommandResult({ state, endCause, message }: SessionPendingInput): boolean {
  return (
    state === "cancelled" &&
    (endCause === "revoked" || endCause === "policy-refused") &&
    isExecCompletionInputProvenance(message.provenance)
  );
}

export function projectPendingInputMessage(
  input: SessionPendingInput,
  maxChars: number,
  projectProfile = createCurrentUserProfileMessageProjector(resolveCurrentUserProfileDisplay),
  resolveCronJobName?: (jobId: string) => string | undefined,
) {
  if (input.state === "cancelled" && input.message.display === false) {
    return {
      role: "user",
      content: [],
      display: false,
      timestamp: input.acceptedAt,
      __openclaw: { id: `${CHAT_PENDING_INPUT_MESSAGE_PREFIX}${input.id}` },
    };
  }
  if (isHeldCommandResult(input)) {
    return {
      role: "user",
      content: [],
      provenance: { kind: "internal_system", sourceTool: "exec" },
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
  delete metadata.serverTextSlashCommand;
  return {
    ...message,
    timestamp: input.acceptedAt,
    idempotencyKey: undefined,
    __openclaw: {
      ...metadata,
      id: `${CHAT_PENDING_INPUT_MESSAGE_PREFIX}${input.id}`,
    },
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
  const chat =
    scope.storePath &&
    captureRuntimeSessionTarget(
      { storePath: scope.storePath, physicalPaths: options.physicalPaths },
      scope,
    );
  const heldSends = chat ? heldSendRunIds(chat, options.resolveGatewayContext) : undefined;
  const hiddenQueuedRunIds = new Set<string>();
  const visible = page.items.flatMap((input) => {
    const source =
      input.state === "queued" && input.runId.length <= PENDING_INPUT_CORRELATION_MAX_CHARS && chat
        ? getRpcSourceForGateway(input.runId, options.resolveGatewayContext, chat)
        : undefined;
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
    return [{ input, message, source }];
  });
  const messages = replaceOversizedChatHistoryMessages({
    messages: visible.map(({ message }) => message),
    maxSingleMessageBytes: Math.floor(
      PENDING_INPUT_DISPLAY_MAX_BYTES / Math.max(page.items.length, 1),
    ),
  }).messages;
  let waitingFor: ChatPendingInputsPage["waitingFor"];
  if (chat && options.queuedRunIds) {
    for (const runId of options.queuedRunIds) {
      if (hiddenQueuedRunIds.has(runId)) {
        continue;
      }
      const source = getRpcSourceForGateway(runId, options.resolveGatewayContext, chat);
      if (source && isWaitingChatInput(source)) {
        waitingFor = waitingForOwner(source);
        break;
      }
    }
  }
  return {
    ...page,
    ...(waitingFor ? { waitingFor } : {}),
    ...(options.includeQueueObservation && hasQueuedInput !== undefined ? { hasQueuedInput } : {}),
    ...(options.queuedRunIds
      ? { queuedCount: Math.max(0, options.queuedRunIds.size - hiddenQueuedRunIds.size) }
      : {}),
    items: visible.map(({ input: item, source }, index) => {
      const replaced = messages[index];
      const replacedRecord = asOptionalRecord(replaced);
      const displayMessage =
        source?.input.isInternalTextSlashCommandTurn === true && replacedRecord
          ? {
              ...replacedRecord,
              __openclaw: {
                ...asOptionalRecord(replacedRecord["__openclaw"]),
                serverTextSlashCommand: true,
              },
            }
          : replaced;
      const display: ChatPendingInputsPage["items"][number] = {
        id: item.id,
        acceptedAt: item.acceptedAt,
        state: item.state,
        message: displayMessage,
      };
      if (item.endCause) {
        display.endCause = item.endCause;
      }
      if (item.runId.length <= PENDING_INPUT_CORRELATION_MAX_CHARS) {
        display.runId = item.runId;
        if (item.state === "queued" && options.queuedRunIds?.has(item.runId)) {
          display.queued = true;
          if (heldSends?.has(item.runId)) {
            display.paused = true;
          }
        }
        if (source) {
          display.steerNow = readSessionControllerSteerNow(source.input);
          if (source.input.paused) {
            display.paused = true;
          }
          if (isWaitingChatInput(source)) {
            display.order = source.input.sequence;
            display.steerOutcome = source.input.steerOutcome;
            if (isSessionControllerInputBehindStuckRun(source.input)) {
              display.stuck = true;
            }
          }
        }
      }
      return display;
    }),
  };
}
