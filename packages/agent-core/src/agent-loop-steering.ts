import type { AgentEventSink } from "./agent-stream-response.js";
import {
  attachInternalSteeringQueueObserver,
  commitInternalToolTurnInput,
  getInternalSteeringQueueObserver,
  getInternalSyncSteeringGetter,
  hasInternalSteeringPreparation,
  prepareInternalSteeringMessage,
} from "./internal-hooks.js";
import { isOpenClawSystemUpdateMessage, orderSystemUpdateMessages } from "./operator-messages.js";
import type { AgentContext, AgentLoopConfig, AgentMessage } from "./types.js";

export async function commitInputMessages(
  messages: AgentMessage[],
  context: AgentContext,
  config: AgentLoopConfig,
  emit: AgentEventSink,
  newMessages: AgentMessage[],
  signal: AbortSignal | undefined,
  onUserMessage: () => void,
  lookup = { spentMs: 0 },
): Promise<boolean> {
  let injectedMessage = false;
  for (const message of orderSystemUpdateMessages(messages)) {
    if (config.consumeQueuedMessageCancellation?.(message)) {
      continue;
    }
    if (signal && hasInternalSteeringPreparation(message)) {
      const startedAt = performance.now();
      const finish = await prepareInternalSteeringMessage(
        message,
        signal,
        startedAt - lookup.spentMs,
      );
      lookup.spentMs += performance.now() - startedAt;
      const cancelled = config.consumeQueuedMessageCancellation?.(message);
      finish?.(!signal.aborted && !cancelled);
      if (signal.aborted) {
        break;
      }
      if (cancelled) {
        continue;
      }
    }
    await emit({ type: "message_start", message });
    if (config.consumeQueuedMessageCancellation?.(message)) {
      continue;
    }
    if (message.role === "user") {
      onUserMessage();
    }
    context.messages.push(message);
    newMessages.push(message);
    if (!isOpenClawSystemUpdateMessage(message)) {
      commitInternalToolTurnInput(config.completesToolTurn);
    }
    await emit({ type: "message_end", message });
    injectedMessage = true;
  }
  return injectedMessage;
}

export function getSteeringAtCheckpoint(
  config: AgentLoopConfig,
): AgentMessage[] | Promise<AgentMessage[]> {
  const callback = config.getSteeringMessages;
  if (!callback) {
    return [];
  }
  return getInternalSyncSteeringGetter(callback)?.() ?? callback.call(config);
}

export function hasUndeliveredSteering(config: AgentLoopConfig): boolean {
  return getInternalSteeringQueueObserver(config.getSteeringMessages)?.hasPendingInput?.() === true;
}

/** Between the tools of one batch, only input that may skip the remaining calls is taken. */
export function getSteeringBetweenTools(
  config: AgentLoopConfig,
): AgentMessage[] | Promise<AgentMessage[]> {
  const queue = getInternalSteeringQueueObserver(config.getSteeringMessages);
  return queue?.interruptsStep?.() === false ? [] : getSteeringAtCheckpoint(config);
}

export function createStreamedSteeringConfig(config: AgentLoopConfig) {
  let streamedSteering: Promise<AgentMessage[]> | undefined;
  const streamedConfig: AgentLoopConfig = {
    ...config,
    getSteeringMessages: async () => {
      if (streamedSteering) {
        return streamedSteering;
      }
      const steering = getSteeringBetweenTools(config);
      if (Array.isArray(steering)) {
        if (steering.length > 0) {
          streamedSteering = Promise.resolve(steering);
        }
        return steering;
      }
      const drain = (streamedSteering = steering);
      const messages = await drain;
      if (messages.length === 0 && streamedSteering === drain) {
        streamedSteering = undefined;
      }
      return messages;
    },
  };
  if (streamedConfig.getSteeringMessages) {
    attachInternalSteeringQueueObserver(
      streamedConfig.getSteeringMessages,
      getInternalSteeringQueueObserver(config.getSteeringMessages),
    );
  }
  return {
    config: streamedConfig,
    getTerminalConfig: () => (streamedSteering ? streamedConfig : config),
  };
}
