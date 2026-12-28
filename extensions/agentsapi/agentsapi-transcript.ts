import type { Turn } from "openai/resources/beta/agents/sessions/turns";
import {
  createAgentHarnessToolCallMessage,
  createAgentHarnessToolResultMessage,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  projectAgentHarnessTranscriptMessageForDisplay,
  type AgentHarnessAttemptParamsV2,
  type AgentMessage,
  type AnyAgentTool,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { NativeSessionBindingAuthority } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import {
  appendSessionTranscriptMessageByIdentityStrict,
  publishSessionTranscriptUpdateByIdentity,
  withSessionTranscriptWrite,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { AgentsApiFunctionCall, AgentsApiItem } from "./agentsapi-client.js";
import {
  agentsApiNativeTool,
  agentsApiNativeToolDetails,
  agentsApiNativeToolOutcome,
  agentsApiNativeToolOutput,
} from "./agentsapi-native-items.js";
import { requireAgentsApiSessionTarget } from "./agentsapi-target.js";

type TranscriptAssertion = NativeSessionBindingAuthority["assertLegacyCurrent"];

export function bindAgentsApiTranscriptAuthority(
  owner: TranscriptAssertion,
  signal: AbortSignal,
): TranscriptAssertion {
  const assertCurrent = () => {
    owner();
    signal.throwIfAborted();
  };
  const prepare = owner.prepareSessionSource;
  return prepare
    ? Object.assign(assertCurrent, {
        async prepareSessionSource() {
          const source = await prepare();
          return {
            ...source,
            assertCurrent: () => {
              source.assertCurrent();
              signal.throwIfAborted();
            },
            assertPreparedCurrent: () => {
              (source.assertPreparedCurrent ?? source.assertCurrent)();
              signal.throwIfAborted();
            },
          };
        },
      })
    : assertCurrent;
}

export async function recordAgentsApiNativeToolTranscript(
  params: AgentHarnessAttemptParamsV2,
  sessionId: string,
  turnId: string,
  item: AgentsApiItem,
  assertCurrent: () => void,
  nextTimestamp: () => number,
  options: {
    enclosingStatus?: string;
    capturedOutput?: string;
    captureTruncated?: boolean;
    historical?: boolean;
  } = {},
): Promise<boolean> {
  assertCurrent();
  const tool = agentsApiNativeTool(item, params);
  if (!tool || !["completed", "failed", "incomplete"].includes(item.status ?? "")) {
    return false;
  }
  const id = `agentsapi:${sessionId}:${turnId}:${item.id}`;
  const outcome = agentsApiNativeToolOutcome(item, options.enclosingStatus);
  const output = agentsApiNativeToolOutput(item, options.capturedOutput);
  const details = agentsApiNativeToolDetails(
    sessionId,
    turnId,
    item,
    outcome,
    options.capturedOutput,
  );
  const text =
    output ??
    (item.type === "web_search_call"
      ? `Web search ${outcome.status}; native search results are unavailable.`
      : (outcome.error ?? `${tool.name} ${outcome.status}`));
  await recordAgentsApiNativeToolInvocation(
    params,
    sessionId,
    turnId,
    item,
    assertCurrent,
    nextTimestamp,
    options.historical,
  );
  await appendAgentsApiTranscriptMessage(
    params,
    {
      ...createAgentHarnessToolResultMessage(
        { id, name: tool.name, text, isError: outcome.isError, details },
        nextTimestamp(),
      ),
      __openclaw: {
        toolOutput: {
          source: "execution",
          modelInput: "unverified",
          ...(outcome.outcomeUnknown ? { outcome: "unknown" } : {}),
          ...(options.captureTruncated ? { captureTruncated: true } : {}),
        },
        ...(item.type === "web_search_call" ? { resultContentSource: "network" } : {}),
      },
      idempotencyKey: `${id}:result`,
    },
    assertCurrent,
    undefined,
    options.historical,
  );
  return true;
}

export async function recordAgentsApiNativeToolInvocation(
  params: AgentHarnessAttemptParamsV2,
  sessionId: string,
  turnId: string,
  item: AgentsApiItem,
  assertCurrent: () => void,
  nextTimestamp: () => number,
  historical = false,
): Promise<boolean> {
  assertCurrent();
  const tool = agentsApiNativeTool(item, params);
  if (!tool || !canRecordAgentsApiNativeToolInvocation(item)) {
    return false;
  }
  const id = `agentsapi:${sessionId}:${turnId}:${item.id}`;
  await appendAgentsApiTranscriptMessage(
    params,
    {
      ...createAgentHarnessToolCallMessage(
        { api: "openai-agents", provider: "openai", modelId: params.model.id },
        { id, name: tool.name, arguments: tool.args },
        nextTimestamp(),
      ),
      idempotencyKey: `${id}:call`,
    },
    assertCurrent,
    undefined,
    historical,
  );
  return true;
}

export async function recordAgentsApiToolTranscript(
  params: AgentHarnessAttemptParamsV2,
  call: AgentsApiFunctionCall,
  result: Awaited<ReturnType<AnyAgentTool["execute"]>>,
  isError: boolean,
  assertCurrent: () => void,
): Promise<void> {
  const identity = `agentsapi:tool:${call.turn_id}:${call.call_id}`;
  const attribution = {
    api: "openai-agents" as const,
    provider: "openai",
    modelId: params.model.id,
  };
  const toolCall = {
    ...createAgentHarnessToolCallMessage(
      attribution,
      { id: call.call_id, name: call.name, arguments: asOptionalRecord(call.arguments) ?? {} },
      Date.now(),
    ),
    idempotencyKey: `${identity}:call`,
  };
  const toolResult = {
    ...createAgentHarnessToolResultMessage(
      {
        id: call.call_id,
        name: call.name,
        content: result.content,
        details: result.details,
        isError,
      },
      Date.now(),
    ),
    idempotencyKey: `${identity}:result`,
  };
  await appendAgentsApiTranscriptMessage(params, toolCall, assertCurrent);
  await appendAgentsApiTranscriptMessage(params, toolResult, assertCurrent);
}

export async function appendAgentsApiTranscriptMessage<TMessage extends AgentMessage>(
  params: AgentHarnessAttemptParamsV2,
  message: TMessage,
  assertCurrent: TranscriptAssertion,
  assistantItemIds?: readonly string[],
  historical = false,
): Promise<TMessage> {
  assertCurrent();
  const target = requireAgentsApiSessionTarget(params);
  let runId: string | undefined = historical ? undefined : params.runId;
  let attributedMessage = message;
  let existing = false;
  const idempotencyKey = asOptionalRecord(message)?.idempotencyKey;
  if (typeof idempotencyKey === "string") {
    const facts = await withSessionTranscriptWrite(target, (transcript) =>
      transcript.readMessageFacts({ idempotencyKeys: [idempotencyKey] }),
    );
    assertCurrent();
    if (facts.existingIdempotencyKeys.has(idempotencyKey)) {
      existing = true;
      const stored = asOptionalRecord(facts.messagesByIdempotencyKey.get(idempotencyKey));
      const storedRunId = asOptionalRecord(stored?.["__openclaw"])?.runId;
      runId = typeof storedRunId === "string" ? storedRunId : undefined;
      const metadata = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
      if (metadata) {
        const { runId: _currentRunId, ...retained } = metadata;
        attributedMessage = {
          ...message,
          __openclaw: { ...retained, ...(runId ? { runId } : {}) },
        };
      }
      if (stored) {
        // Visibility belongs to the original execution turn, not a later
        // reconciliation. Keep only those stored fields; strict append must
        // still compare the reconstructed message content and tool payload.
        attributedMessage = { ...attributedMessage };
        for (const field of ["display", "excludeFromContext"] as const) {
          if (Object.hasOwn(stored, field)) {
            Reflect.set(attributedMessage, field, stored[field]);
          } else {
            Reflect.deleteProperty(attributedMessage, field);
          }
        }
      }
    }
  }
  const append = await appendSessionTranscriptMessageByIdentityStrict({
    ...target,
    config: params.config,
    runId,
    message:
      existing || historical || runId !== params.runId
        ? attributedMessage
        : projectAgentHarnessTranscriptMessageForDisplay({
            hidden: params.trigger === "memory" || params.privateCompletion === true,
            privateCompletion: params.privateCompletion,
            inputProvenance: params.inputProvenance,
            message: attributedMessage,
          }),
    preparation: { source: assertCurrent },
  });
  assertCurrent();
  if (append.kind !== "result") {
    throw new Error("Agents API transcript append was refused");
  }
  if (assistantItemIds) {
    await publishSessionTranscriptUpdateByIdentity({
      ...target,
      update: {
        message: append.result.message,
        messageId: append.result.messageId,
        ...(append.result.anchor ? { anchor: append.result.anchor } : {}),
        runId: params.runId,
        assistantItemIds,
      },
    });
    assertCurrent();
  }
  return append.result.message;
}

export function* iterateAgentsApiTranscriptItems(
  turnId: string,
  items: readonly AgentsApiItem[],
  enclosingStatus: string | undefined,
  terminalTurn: boolean,
  recordedGatewayCallIds: ReadonlySet<string>,
  hasObservedCompletion: (itemId: string) => boolean,
): Generator<{ item: AgentsApiItem; terminal: boolean; transcriptReady: boolean }> {
  let transcriptReady = true;
  let deferredFinalSeen = false;
  for (const item of items) {
    if (item.turn_id && item.turn_id !== turnId) {
      throw new Error("Agents API saved item belongs to a different turn");
    }
    const completionObserved = hasObservedCompletion(item.id);
    const terminal =
      terminalTurn ||
      ["completed", "failed", "incomplete"].includes(item.status ?? "") ||
      (item.status == null && completionObserved);
    if (
      transcriptReady &&
      ((deferredFinalSeen && hasAgentsApiTranscriptRecord(item)) ||
        !canRecordAgentsApiTranscriptItem(
          turnId,
          item,
          enclosingStatus,
          recordedGatewayCallIds,
          completionObserved,
        ))
    ) {
      transcriptReady = false;
    }
    deferredFinalSeen ||= isAgentsApiDeferredFinalText(item);
    yield { item, terminal, transcriptReady };
  }
}

function canRecordAgentsApiNativeToolInvocation(item: AgentsApiItem): boolean {
  if (["completed", "failed", "incomplete"].includes(item.status ?? "")) {
    return ["command_execution", "mcp_call", "web_search_call"].includes(item.type);
  }
  if (item.type === "command_execution") {
    return item.command !== undefined && item.cwd !== undefined;
  }
  return false;
}

function canRecordAgentsApiTranscriptItem(
  turnId: string,
  item: AgentsApiItem,
  enclosingStatus: string | undefined,
  recordedGatewayCallIds: ReadonlySet<string>,
  completionObserved = false,
): boolean {
  if (["command_execution", "mcp_call", "web_search_call"].includes(item.type)) {
    return canRecordAgentsApiNativeToolInvocation(item);
  }
  if (item.type === "function_call") {
    return item.call_id !== undefined && recordedGatewayCallIds.has(`${turnId}:${item.call_id}`);
  }
  if (
    item.type === "reasoning" ||
    (item.type === "message" && item.role === "assistant" && item.phase === "commentary")
  ) {
    return canRecordAgentsApiTranscriptText(item, enclosingStatus, completionObserved);
  }
  return true;
}

export function canRecordAgentsApiTranscriptText(
  item: AgentsApiItem,
  enclosingStatus?: string,
  completionObserved = false,
): boolean {
  if (["completed", "failed", "incomplete"].includes(item.status ?? "")) {
    return true;
  }
  return (
    item.status == null &&
    (completionObserved || (item.type === "reasoning" && enclosingStatus === "completed"))
  );
}

function isAgentsApiDeferredFinalText(item: AgentsApiItem): boolean {
  return (
    item.type === "message" &&
    item.role === "assistant" &&
    item.phase !== "commentary" &&
    item.status === "completed" &&
    Boolean(item.content?.some((part) => part.type === "output_text" && part.text))
  );
}

function hasAgentsApiTranscriptRecord(item: AgentsApiItem): boolean {
  return (
    ["command_execution", "mcp_call", "web_search_call", "function_call"].includes(item.type) ||
    (item.type === "reasoning" &&
      Boolean(item.summary?.some((part) => part.type === "summary_text" && part.text))) ||
    (item.type === "message" &&
      item.role === "assistant" &&
      item.phase === "commentary" &&
      Boolean(item.content?.some((part) => part.type === "output_text" && part.text)))
  );
}

export function readTextParts(parts: AgentsApiItem["content"], type: string): Map<number, string> {
  const texts = new Map<number, string>();
  parts?.forEach((part, index) => {
    if (part.type === type) {
      texts.set(index, part.text ?? "");
    }
  });
  return texts;
}

export function joinTextParts(parts: Map<number, string>): string {
  return [...parts.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([, text]) => text)
    .join("");
}

export async function recordAgentsApiNativeHistory(
  params: AgentHarnessAttemptParamsV2,
  nativeSessionId: string,
  entries: Array<{ turn: Turn; items: AgentsApiItem[] }>,
  assertCurrent: () => void,
): Promise<void> {
  for (const { turn, items } of entries) {
    for (const item of items) {
      await recordAgentsApiNativeToolTranscript(
        params,
        nativeSessionId,
        turn.id,
        item,
        assertCurrent,
        Date.now,
        {
          enclosingStatus: turn.status,
          historical: true,
        },
      );
      assertCurrent();
    }
  }
}
