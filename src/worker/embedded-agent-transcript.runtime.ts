import { SYSTEM_PROMPT_UPDATE_HEADER } from "../../packages/agent-core/src/operator-messages.js";
import type { WorkerTranscriptMessage } from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { WORKER_TRANSCRIPT_MAX_BATCH_MESSAGES } from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import type { WorkerInferenceContext } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { WORKER_INFERENCE_MAX_CONTEXT_MESSAGES } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import type { AgentMessage } from "../agents/runtime/index.js";
import type { AgentSessionWriteSettlementRunner } from "../agents/sessions/agent-session.js";
import { readAgentAssistantSource } from "../infra/agent-events.js";
import {
  hasRuntimeContextMarker,
  isRuntimeContextMessage,
  readRuntimeContextMetadata,
  type Context,
  type Message,
  type AssistantMessageEventStreamLike,
} from "../llm/types.js";
import { projectWorkerTextOrImageContent } from "./assistant-message-projection.js";
import {
  windowWorkerReplayMessages,
  type WorkerReplayMessageWindowUnavailable,
} from "./replay-message-window.js";
import {
  isWorkerTranscriptMessageFrameSafe,
  toWorkerTranscriptMessage,
  type WorkerMessageProjection,
  type WorkerProviderReplayUnavailable,
} from "./transcript-message.js";

function toWorkerInferenceMessage(
  message: Message,
): WorkerMessageProjection<WorkerInferenceContext["messages"][number]> {
  if (hasRuntimeContextMarker(message) && !isRuntimeContextMessage(message)) {
    throw new Error(
      "Cloud worker cannot preserve runtime context with media. Stop or reclaim the cloud worker, then retry locally.",
    );
  }
  if (isRuntimeContextMessage(message)) {
    return {
      kind: "complete",
      message: {
        role: "user",
        content: message.content,
        timestamp: message.timestamp,
        runtimeContext: readRuntimeContextMetadata(message),
      },
    };
  }
  if (message.role === "user") {
    return {
      kind: "complete",
      message: {
        role: "user",
        content:
          typeof message.content === "string"
            ? message.content
            : message.content.map(projectWorkerTextOrImageContent),
        timestamp: message.timestamp,
        ...(message.operatorMessage ? { operatorMessage: message.operatorMessage } : {}),
      },
    };
  }
  const projected = toWorkerTranscriptMessage(message, "inference");
  if (!projected) {
    throw new Error(`Unsupported inference message role: ${message.role}`);
  }
  return projected;
}

type WorkerInferenceContextProjection =
  | { kind: "complete"; context: WorkerInferenceContext }
  | {
      kind: "provider-replay-unavailable";
      details: WorkerProviderReplayUnavailable | WorkerReplayMessageWindowUnavailable;
    };

function carriesPromptUpdate(message: Message): boolean {
  return (
    isRuntimeContextMessage(message) &&
    (typeof message.content === "string"
      ? message.content
      : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
    ).includes(SYSTEM_PROMPT_UPDATE_HEADER)
  );
}

function windowInferenceMessages(messages: Message[]) {
  for (let limit = WORKER_INFERENCE_MAX_CONTEXT_MESSAGES; ;) {
    const windowed = windowWorkerReplayMessages(messages, limit);
    if (windowed.kind === "provider-replay-unavailable") {
      return windowed;
    }
    const carried = messages
      .slice(0, messages.length - windowed.messages.length)
      .filter(carriesPromptUpdate);
    if (carried.length + windowed.messages.length <= WORKER_INFERENCE_MAX_CONTEXT_MESSAGES) {
      return { kind: "complete" as const, messages: [...carried, ...windowed.messages] };
    }
    limit = WORKER_INFERENCE_MAX_CONTEXT_MESSAGES - carried.length;
  }
}

export function toWorkerInferenceContext(context: Context): WorkerInferenceContextProjection {
  const windowed = windowInferenceMessages(context.messages);
  if (windowed.kind === "provider-replay-unavailable") {
    return windowed;
  }
  const messages: WorkerInferenceContext["messages"] = [];
  for (const message of windowed.messages) {
    const projected = toWorkerInferenceMessage(message);
    if (projected.kind === "provider-replay-unavailable") {
      return projected;
    }
    messages.push(projected.message);
  }
  return {
    kind: "complete",
    context: {
      ...(context.systemPrompt === undefined ? {} : { systemPrompt: context.systemPrompt }),
      messages,
      ...(context.tools
        ? {
            tools: context.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            })),
          }
        : {}),
    },
  };
}

export type WorkerTranscriptClient = {
  commit: (messages: WorkerTranscriptMessage[], onSubmitted?: () => void) => Promise<unknown>;
};

export function createWorkerTranscriptRuntime(
  client: WorkerTranscriptClient,
  signal?: AbortSignal,
) {
  let pipeliningInput = false;
  let bufferedTranscriptMessages: WorkerTranscriptMessage[] | undefined;
  const pendingTranscriptMessages: WorkerTranscriptMessage[] = [];
  let failedCommit: { error: unknown } | undefined;
  const onMessagePersisted = (message: AgentMessage) => {
    const projected = toWorkerTranscriptMessage(message, "transcript");
    if (!projected) {
      return;
    }
    if (projected.kind === "provider-replay-unavailable") {
      throw new Error(
        `Worker transcript cannot persist authoritative provider replay: ${projected.details.reason}.`,
      );
    }
    const itemId = readAgentAssistantSource(message)?.itemId;
    if (projected.message.role === "assistant" && itemId) {
      projected.message.itemId = itemId;
    }
    if (!isWorkerTranscriptMessageFrameSafe(projected.message)) {
      throw new Error("Worker transcript message exceeds the protocol payload limit.");
    }
    if (bufferedTranscriptMessages) {
      bufferedTranscriptMessages.push(projected.message);
      return;
    }
    pendingTranscriptMessages.push(projected.message);
  };
  const flushTranscript = async (onSubmitted?: () => void) => {
    while (pendingTranscriptMessages.length > 0) {
      if (signal?.aborted) {
        if (failedCommit) {
          throw failedCommit.error;
        }
        return;
      }
      const batch = pendingTranscriptMessages.slice(0, WORKER_TRANSCRIPT_MAX_BATCH_MESSAGES);
      try {
        if (onSubmitted && batch.length === pendingTranscriptMessages.length) {
          await client.commit(batch, onSubmitted);
        } else {
          await client.commit(batch);
        }
      } catch (error) {
        failedCommit = { error };
        throw error;
      }
      failedCommit = undefined;
      pendingTranscriptMessages.splice(0, batch.length);
    }
  };
  let sessionWriteQueue: Promise<unknown> = Promise.resolve();
  const withSessionWriteSettlement: AgentSessionWriteSettlementRunner = <T>(
    operation: () => Promise<T> | T,
  ): Promise<T> => {
    const result = sessionWriteQueue.then(async () => {
      const value = await operation();
      if (!pipeliningInput) {
        await flushTranscript();
      }
      return value;
    });
    sessionWriteQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const withPipelinedInput = async (operation: () => Promise<void>) => {
    pipeliningInput = true;
    try {
      await operation();
    } finally {
      pipeliningInput = false;
    }
  };
  const startInference = async (
    start: (signal: AbortSignal | undefined) => AssistantMessageEventStreamLike,
    inferenceSignal?: AbortSignal,
  ): Promise<AssistantMessageEventStreamLike> => {
    pipeliningInput = false;
    if (pendingTranscriptMessages.length === 0) {
      return start(inferenceSignal);
    }
    const controller = new AbortController();
    const combinedSignal = inferenceSignal
      ? AbortSignal.any([inferenceSignal, controller.signal])
      : controller.signal;
    let stream: Promise<AssistantMessageEventStreamLike> | undefined;
    const submit = () => {
      if (!stream) {
        stream = Promise.resolve().then(() => start(combinedSignal));
        void stream.catch(() => {});
      }
    };
    try {
      await flushTranscript(submit);
      submit();
      return await stream!;
    } catch (error) {
      controller.abort(error);
      await stream?.then((active) => active.result()).catch(() => undefined);
      throw error;
    }
  };
  const beginBufferedAttempt = () => {
    bufferedTranscriptMessages = [];
  };
  const commitBufferedAttempt = async () => {
    const buffered = bufferedTranscriptMessages;
    bufferedTranscriptMessages = undefined;
    if (!buffered || buffered.length === 0) {
      return;
    }
    pendingTranscriptMessages.push(...buffered);
    await flushTranscript();
  };
  const discardBufferedAttempt = () => {
    bufferedTranscriptMessages = undefined;
  };
  return {
    onMessagePersisted,
    withSessionWriteSettlement,
    withPipelinedInput,
    startInference,
    beginBufferedAttempt,
    commitBufferedAttempt,
    discardBufferedAttempt,
  };
}
