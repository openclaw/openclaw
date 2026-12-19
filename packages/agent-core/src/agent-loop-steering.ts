import type { AgentEventSink } from "./agent-stream-response.js";
import {
  attachInternalSteeringQueueObserver,
  commitInternalToolTurnInput,
  getInternalSteeringQueueObserver,
  getInternalSyncSteeringGetter,
  hasInternalSteeringPreparation,
  prepareInternalSteeringMessage,
} from "./internal-hooks.js";
import { isInterruptingInput, orderSystemUpdateMessages } from "./operator-messages.js";
import type { AgentContext, AgentLoopConfig, AgentMessage } from "./types.js";

export async function commitInputMessages(
  messages: AgentMessage[],
  context: AgentContext,
  config: AgentLoopConfig,
  emit: AgentEventSink,
  newMessages: AgentMessage[],
  signal: AbortSignal | undefined,
  onUserMessage: () => void,
): Promise<"passive" | "interrupting" | undefined> {
  let injectedMessage: "passive" | "interrupting" | undefined;
  let batchStartedAt: number | undefined;
  for (const message of orderSystemUpdateMessages(messages)) {
    if (config.consumeQueuedMessageCancellation?.(message)) {
      continue;
    }
    if (signal && hasInternalSteeringPreparation(message)) {
      batchStartedAt ??= performance.now();
      const finish = await prepareInternalSteeringMessage(message, signal, batchStartedAt);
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
    if (isInterruptingInput(message)) {
      injectedMessage = "interrupting";
      if (message.role === "user") {
        onUserMessage();
      }
      commitInternalToolTurnInput(config.completesToolTurn);
    }
    context.messages.push(message);
    newMessages.push(message);
    await emit({ type: "message_end", message });
    injectedMessage ??= "passive";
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

export function createStreamedSteeringConfig(config: AgentLoopConfig) {
  let streamedSteering: Promise<AgentMessage[]> | undefined;
  const streamedConfig: AgentLoopConfig = {
    ...config,
    getSteeringMessages: async () => {
      if (streamedSteering) {
        return streamedSteering;
      }
      const steering = getSteeringAtCheckpoint(config);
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
