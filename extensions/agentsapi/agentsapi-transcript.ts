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
import type { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import type { SessionTurnHistory } from "openclaw/plugin-sdk/session-transcript-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { AgentsApiFunctionCall, AgentsApiItem } from "./agentsapi-client.js";
import {
  agentsApiNativeTool,
  agentsApiNativeToolDetails,
  agentsApiNativeToolOutcome,
  agentsApiNativeToolOutput,
} from "./agentsapi-native-items.js";

type TranscriptAssertion = NativeSessionBindingAuthority["assertLegacyCurrent"];

export function bindAgentsApiTranscriptAuthority(
  owner: TranscriptAssertion,
  assertActive: () => void,
): TranscriptAssertion {
  const assertCurrent = () => {
    owner();
    assertActive();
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
              assertActive();
            },
            assertPreparedCurrent: () => {
              (source.assertPreparedCurrent ?? source.assertCurrent)();
              assertActive();
            },
          };
        },
      })
    : assertCurrent;
}

function projectAgentsApiTranscriptMessage<T extends AgentMessage>(
  params: AgentHarnessAttemptParamsV2,
  message: T,
): T {
  return projectAgentHarnessTranscriptMessageForDisplay({
    hidden: params.trigger === "memory" || params.privateCompletion === true,
    privateCompletion: params.privateCompletion,
    inputProvenance: params.inputProvenance,
    message,
  });
}

export async function recordAgentsApiNativeToolTranscript(
  params: AgentHarnessAttemptParamsV2,
  history: SessionTurnHistory,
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
  const messages = [
    createAgentsApiNativeToolCall(params, id, tool, nextTimestamp()),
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
  ];
  await history.append(
    options.historical
      ? messages
      : messages.map((message) => projectAgentsApiTranscriptMessage(params, message)),
    { onlyUnsaved: true },
  );
  assertCurrent();
  return true;
}

function createAgentsApiNativeToolCall(
  params: AgentHarnessAttemptParamsV2,
  id: string,
  tool: NonNullable<ReturnType<typeof agentsApiNativeTool>>,
  timestamp: number,
) {
  return {
    ...createAgentHarnessToolCallMessage(
      { api: "openai-agents", provider: "openai", modelId: params.model.id },
      { id, name: tool.name, arguments: tool.args },
      timestamp,
    ),
    idempotencyKey: `${id}:call`,
  };
}

export async function recordAgentsApiNativeToolInvocation(
  params: AgentHarnessAttemptParamsV2,
  history: SessionTurnHistory,
  sessionId: string,
  turnId: string,
  item: AgentsApiItem,
  assertCurrent: () => void,
  nextTimestamp: () => number,
): Promise<boolean> {
  assertCurrent();
  const tool = agentsApiNativeTool(item, params);
  if (!tool || !canRecordAgentsApiNativeToolInvocation(item)) {
    return false;
  }
  const id = `agentsapi:${sessionId}:${turnId}:${item.id}`;
  await history.append(
    [
      projectAgentsApiTranscriptMessage(
        params,
        createAgentsApiNativeToolCall(params, id, tool, nextTimestamp()),
      ),
    ],
    {
      onlyUnsaved: true,
    },
  );
  assertCurrent();
  return true;
}

export async function recordAgentsApiToolTranscript(
  params: AgentHarnessAttemptParamsV2,
  history: SessionTurnHistory,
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
  assertCurrent();
  await history.append(
    [
      projectAgentsApiTranscriptMessage(params, toolCall),
      projectAgentsApiTranscriptMessage(params, toolResult),
    ],
    { onlyUnsaved: true },
  );
  assertCurrent();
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
      !canRecordAgentsApiTranscriptItem(
        turnId,
        item,
        enclosingStatus,
        recordedGatewayCallIds,
        completionObserved,
      )
    ) {
      transcriptReady = false;
    }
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
  history: SessionTurnHistory,
  nativeSessionId: string,
  entries: Array<{ turn: Turn; items: AgentsApiItem[] }>,
  assertCurrent: () => void,
): Promise<void> {
  for (const { turn, items } of entries) {
    for (const item of items) {
      await recordAgentsApiNativeToolTranscript(
        params,
        history,
        nativeSessionId,
        turn.id,
        item,
        assertCurrent,
        Date.now,
        { enclosingStatus: turn.status, historical: true },
      );
      assertCurrent();
    }
  }
}

export function countAgentsApiUndeliveredInputs(
  entries: ReturnType<SessionManager["getBranch"]>,
  nativeSessionId: string,
  turn: Turn,
  afterRestart: boolean,
): number {
  const turnKey = `agentsapi:${nativeSessionId}:${turn.id}`;
  const messages = entries.flatMap((entry) =>
    entry.type === "message" ? [asOptionalRecord(entry.message)] : [],
  );
  const keys = messages.map((message) =>
    typeof message?.idempotencyKey === "string" ? message.idempotencyKey : "",
  );
  if (keys.includes(turnKey)) {
    return 0;
  }
  const previousTurn = keys.findLastIndex(
    (key) =>
      key.startsWith("agentsapi:") &&
      ![`${turnKey}:`, `agentsapi:tool:${turn.id}:`].some((own) => key.startsWith(own)),
  );
  const inputs = messages
    .slice(previousTurn + 1)
    .filter(
      (message) =>
        message?.role === "user" && asOptionalRecord(message.provenance)?.sourceTool !== "restart",
    );
  const endedBefore = ((turn.completed_at ?? Infinity) + 1) * 1_000;
  const unsent =
    afterRestart && inputs.some((message) => Number(message?.timestamp) >= endedBefore);
  return unsent ? 0 : inputs.length;
}
