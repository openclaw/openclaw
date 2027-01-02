import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { ObservedToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import {
  withAssistantTurnTaint,
  withToolResultContentSource,
} from "../../../packages/agent-core/src/turn-taint.js";
import { acquireSessionActorStorage } from "../../config/sessions/session-actor-storage-acquisition.js";
import {
  captureSessionActorStorageOwner,
  runWithSessionActorStorage,
} from "../../config/sessions/session-actor-storage-binding.js";
import { createSessionTurnHistory } from "../../config/sessions/session-turn-history.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ToolResultMessage } from "../../llm/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AgentMessage } from "../runtime/index.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../stream-message-shared.js";
import { boundToolResult } from "./tool-result-bound.js";

const log = createSubsystemLogger("agents/embedded-cli-dispatch");

type CliDispatchTranscriptToolEvent = {
  phase: "start" | "result";
  toolName: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
  resultContentSource?: ObservedToolResultContentSource;
};

export function createCliDispatchTranscriptRecorder(params: {
  sessionId: string;
  sessionKey?: string;
  agentId?: string;
  storePath?: string;
  runId: string;
  prompt: string;
  provider: string;
  model?: string;
  config?: OpenClawConfig;
  abortSignal?: AbortSignal;
  expectedLifecycleRevision?: string;
  expectedWriterRunId?: string;
  senderIsOwner?: boolean;
}) {
  let tail: Promise<void> = Promise.resolve();
  let lastAssistantText = "";
  let lastAssistantTainted = false;
  let lastWrittenAssistantText = "";
  let finalized = false;
  let turnTainted = false;
  let hostResultTainted = false;
  let toolRecordSequence = 0;
  let recordSequence = 0;

  const scope = {
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    storePath: params.storePath,
    expectedLifecycleRevision: params.expectedLifecycleRevision,
    expectedWriterRunId: params.expectedWriterRunId,
  };
  const memory = captureSessionActorStorageOwner(scope, { assertCurrent() {}, authorize() {} });
  if (memory) {
    scope.agentId = memory.agentId;
    scope.storePath = memory.path;
  }
  const selected = acquireSessionActorStorage(scope, {
    lifetime: { assertCurrent() {}, assertReadable() {} },
    authority: { assertCurrent() {}, authorize() {} },
  });
  void selected.catch(() => {});
  const history = createSessionTurnHistory({
    ...scope,
    runId: params.runId,
    config: params.config,
    signal: params.abortSignal,
  });

  const enqueue = (build: () => AgentMessage | Promise<AgentMessage>) => {
    const idempotencyKey = `cli-dispatch:${params.runId}:${String((recordSequence += 1))}`;
    tail = tail.then(async () => {
      const message = Object.assign({}, await build(), { idempotencyKey });
      const append = () => history.append([message]);
      const binding = await selected;
      if (memory && !binding) {
        return;
      }
      await (binding ? runWithSessionActorStorage(binding, append) : append());
    });
    tail = tail.catch((error: unknown) => {
      log.warn(
        `cli dispatch transcript append failed: runId=${params.runId} error=${String(error)}`,
      );
    });
  };

  const model = {
    api: "cli",
    provider: params.provider,
    id: params.model ?? "",
  };

  type AssistantBuildParams = Parameters<typeof buildAssistantMessage>[0];
  const buildZeroUsageAssistantMessage = (
    content: AssistantBuildParams["content"],
    stopReason: AssistantBuildParams["stopReason"],
    tainted: boolean,
  ) => {
    const message = buildAssistantMessage({
      model,
      content,
      stopReason,
      usage: buildUsageWithNoCost({}),
    });
    return withAssistantTurnTaint(message, tainted);
  };
  const appendAssistantSnapshot = (
    text: string,
    stopReason: "aborted" | "stop",
    tainted: boolean,
  ) => {
    if (text && text !== lastWrittenAssistantText) {
      lastWrittenAssistantText = text;
      enqueue(() => buildZeroUsageAssistantMessage([{ type: "text", text }], stopReason, tainted));
    }
  };

  enqueue(() => ({
    role: "user",
    content: [{ type: "text", text: params.prompt }],
    timestamp: Date.now(),
    ...(params.senderIsOwner !== undefined
      ? { __openclaw: { senderIsOwner: params.senderIsOwner } }
      : {}),
  }));

  return {
    noteToolResultTaint: () => {
      hostResultTainted = true;
    },
    noteToolEvent: (event: CliDispatchTranscriptToolEvent) => {
      if (finalized) {
        return;
      }
      toolRecordSequence += 1;
      const toolCallId =
        event.toolCallId?.trim() || `${params.runId}-tool-${String(toolRecordSequence)}`;
      if (event.phase === "start") {
        const taintedAtStart = turnTainted;
        enqueue(() =>
          buildZeroUsageAssistantMessage(
            [
              {
                type: "toolCall",
                id: toolCallId,
                name: event.toolName,
                arguments: event.args ?? {},
              },
            ],
            "toolUse",
            taintedAtStart,
          ),
        );
        return;
      }
      const resultContentSource =
        event.resultContentSource ?? (hostResultTainted ? "untrusted-memory" : undefined);
      turnTainted ||= resultContentSource !== undefined;
      enqueue(async () =>
        withToolResultContentSource(
          await boundToolResult(
            {
              role: "toolResult",
              toolCallId,
              toolName: event.toolName,
              content: normalizeToolResultContent(event.result),
              details: asOptionalObjectRecord(asOptionalObjectRecord(event.result)?.details),
              isError: event.isError === true,
              timestamp: Date.now(),
            } satisfies ToolResultMessage,
            undefined,
            params.agentId
              ? { owner: { agentId: params.agentId, sessionId: params.sessionId } }
              : undefined,
          ),
          resultContentSource,
        ),
      );
    },
    noteAssistantText: (text: string) => {
      if (!finalized && text.trim()) {
        lastAssistantText = text;
        lastAssistantTainted = turnTainted;
      }
    },
    flushAssistantSnapshot: () => {
      if (finalized) {
        return;
      }
      appendAssistantSnapshot(lastAssistantText.trim(), "aborted", lastAssistantTainted);
    },
    finalize: async (finalText?: string) => {
      if (!finalized) {
        finalized = true;
        const text = finalText?.trim();
        appendAssistantSnapshot(
          text || lastAssistantText.trim(),
          "stop",
          text ? turnTainted || hostResultTainted : lastAssistantTainted,
        );
      }
      await tail;
      await selected.then(
        (binding) => binding?.actor.release(),
        () => {},
      );
    },
  };
}

function normalizeToolResultContent(result: unknown): ToolResultMessage["content"] {
  if (typeof result === "string") {
    return result ? [{ type: "text", text: result }] : [];
  }
  const content = Array.isArray(result) ? result : asOptionalObjectRecord(result)?.content;
  if (!Array.isArray(content)) {
    return [];
  }
  return content.flatMap<ToolResultMessage["content"][number]>((block) => {
    if (typeof block === "string") {
      return [{ type: "text", text: block }];
    }
    const record = asOptionalObjectRecord(block);
    if (!record) {
      return [];
    }
    const { type, text, data, mimeType } = record;
    if (type === "text" && typeof text === "string") {
      return [{ type: "text", text }];
    }
    if (type === "image" && typeof data === "string" && typeof mimeType === "string") {
      return [{ type: "image", data, mimeType }];
    }
    return [];
  });
}
