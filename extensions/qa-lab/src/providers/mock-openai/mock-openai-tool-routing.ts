import { isDeepStrictEqual } from "node:util";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  type MockOpenAiCodeModeExecSurface,
  type FindMockToolPlan,
  type MockToolPlan,
  MOCK_OPENAI_DEBUG_REQUEST_LIMIT,
  matchesMockCall,
  type ResponsesInputItem,
  type StreamEvent,
  QA_MISSING_READ_PATH,
  parseJsonObjectBody,
} from "./mock-openai-contracts.js";
import {
  extractExactMarkerDirective,
  extractExactReplyDirective,
  findNamedToolDefinition,
  hasToolErrorOutput,
  hasDeclaredTool,
  hasToolDefinition,
} from "./mock-openai-directives.js";
import { buildAssistantEvents, extractPlannedTool } from "./mock-openai-events.js";
import {
  extractAllRequestTexts,
  hasToolOutput,
  extractToolOutput,
  extractToolOutputValue,
  extractLatestToolOutput,
  extractToolOutputCallId,
  extractToolOutputStructuredError,
  findCurrentToolOutput,
  hasReceiptError,
  isCallInCurrentToolTurn,
  isResponsesToolCallOutput,
  parseCodeModeOutput,
  parseToolOutputJson,
  readToolOutputCallId,
} from "./mock-openai-input.js";
import { missingReadError } from "./mock-openai-scenario-task.js";
import {
  buildCustomToolCallEventsWithInput,
  buildToolCallEventsWithArgs as buildRawToolCallEventsWithArgs,
} from "./mock-openai-tooling.js";

export const QA_CODE_MODE_TARGET_MARKER = "qa-code-mode-target:";

function stringifyScenarioToolOutput(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

export function encodeCodeModeTarget(name: string, args: Record<string, unknown>) {
  return Buffer.from(JSON.stringify({ name, args }), "utf8").toString("base64url");
}

function decodeCodeModeTarget(code: string | undefined) {
  const marker = code
    ?.split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith(`// ${QA_CODE_MODE_TARGET_MARKER}`));
  if (!marker) {
    return null;
  }
  const encoded = marker.slice(`// ${QA_CODE_MODE_TARGET_MARKER}`.length).trim();
  const parsed = parseJsonObjectBody(Buffer.from(encoded, "base64url").toString("utf8"));
  return typeof parsed?.name === "string" && isRecord(parsed.args)
    ? { name: parsed.name, args: parsed.args }
    : null;
}

export function resolveCodeModeExecSurface(
  body: Record<string, unknown>,
): MockOpenAiCodeModeExecSurface | null {
  const tools = [
    ...(Array.isArray(body.tools) ? body.tools : []),
    ...(Array.isArray(body.dynamicTools) ? body.dynamicTools : []),
  ];
  const execDefinition = findNamedToolDefinition(tools, "exec");
  if (!execDefinition || !hasToolDefinition(body, "wait")) {
    return null;
  }
  if (execDefinition.type === "custom") {
    return "native";
  }
  const schema = execDefinition.input_schema ?? execDefinition.parameters;
  if (!isRecord(schema)) {
    return null;
  }
  const properties = schema.properties;
  const required = schema.required;
  return isRecord(properties) &&
    Object.hasOwn(properties, "code") &&
    Array.isArray(required) &&
    required.includes("code")
    ? "guest"
    : null;
}

function hasCodeModeExecSurface(body: Record<string, unknown>) {
  return resolveCodeModeExecSurface(body) !== null;
}

export function resolveCurrentToolDeclarationSurface(
  body: Record<string, unknown>,
  input: ResponsesInputItem[],
) {
  const additionalTools = input.flatMap((item) =>
    item.type === "additional_tools" && item.role === "developer" && Array.isArray(item.tools)
      ? item.tools
      : [],
  );
  return {
    ...body,
    instructions: extractAllRequestTexts(
      input.filter((item) => item.role === "system" || item.role === "developer"),
      body,
    ),
    tools: [...(Array.isArray(body.tools) ? body.tools : []), ...additionalTools],
  };
}

function baseCallId(id: string) {
  const separator = id.indexOf("|");
  return separator < 0 ? id : id.slice(0, separator);
}

function findToolCallByCallId(input: ResponsesInputItem[], callId: string) {
  return input.findLast(
    (item) =>
      (item.type === "function_call" || item.type === "custom_tool_call") &&
      matchesMockCall(callId, item.call_id, item.id),
  );
}

function parseToolCallArguments(toolCall: ResponsesInputItem) {
  return typeof toolCall.arguments === "string" && toolCall.arguments
    ? parseJsonObjectBody(toolCall.arguments)
    : null;
}

function readGeneratedCodeModeExecSource(toolCall: ResponsesInputItem | undefined) {
  if (toolCall?.type === "custom_tool_call" && typeof toolCall.input === "string") {
    return toolCall.input;
  }
  const code = toolCall ? parseToolCallArguments(toolCall)?.code : undefined;
  return typeof code === "string" ? code : undefined;
}

function isGeneratedCodeModeExecCall(toolCall: ResponsesInputItem | undefined) {
  const source = toolCall?.name === "exec" ? readGeneratedCodeModeExecSource(toolCall) : undefined;
  return typeof source === "string" && decodeCodeModeTarget(source) !== null;
}

function parseNativeCodeModeOutput(
  output: unknown,
): { status: "waiting"; cellId: string } | { status: "completed"; value: unknown } | null {
  if (!Array.isArray(output)) {
    return null;
  }
  const readText = (item: unknown) =>
    typeof item === "string"
      ? item
      : isRecord(item) && typeof item.text === "string"
        ? item.text
        : null;
  const statusText = readText(output[0]);
  if (!statusText) {
    return null;
  }
  const cellId = /^Script running with cell ID ([^\s\n]+)/u.exec(statusText)?.[1];
  if (cellId) {
    return { status: "waiting", cellId };
  }
  if (!statusText.startsWith("Script completed\n")) {
    return null;
  }
  for (const item of output.slice(1).toReversed()) {
    const text = readText(item);
    if (!text) {
      continue;
    }
    try {
      return { status: "completed", value: JSON.parse(text) as unknown };
    } catch {}
  }
  return null;
}

function asWaitArguments(cellId: unknown, runId: unknown) {
  if (typeof cellId === "string" && cellId && runId === undefined) {
    return { cell_id: cellId };
  }
  return typeof runId === "string" && runId && cellId === undefined ? { runId } : undefined;
}

function readWaitArguments(call: ResponsesInputItem) {
  const args = parseToolCallArguments(call);
  return asWaitArguments(args?.cell_id, args?.runId);
}

function declaredWaitTarget(receipt: Record<string, unknown>) {
  return asWaitArguments(receipt.cellId, receipt.runId);
}

function pendingWaitTarget(receipt: Record<string, unknown> | null) {
  return receipt?.status === "waiting" && !hasReceiptError(receipt)
    ? declaredWaitTarget(receipt)
    : undefined;
}

function readControlReceipt(item: ResponsesInputItem) {
  return (
    parseNativeCodeModeOutput(item.output) ??
    parseCodeModeOutput(stringifyScenarioToolOutput(item.output))
  );
}

function readPendingTarget(item: ResponsesInputItem) {
  return hasReceiptError(item) ? undefined : pendingWaitTarget(readControlReceipt(item));
}

function findGeneratedCodeModeWaitTarget(
  input: ResponsesInputItem[],
  toolCall: ResponsesInputItem,
) {
  if (toolCall.name !== "wait") {
    return undefined;
  }
  const args = readWaitArguments(toolCall);
  if (!args) {
    return undefined;
  }
  // A pending result can authorize only a later wait. An unrelated
  // exec later in the transcript cannot supply the missing root.
  for (let i = input.lastIndexOf(toolCall) - 1; i >= 0; i--) {
    const item = input[i];
    if (!item || !isResponsesToolCallOutput(item) || typeof item.call_id !== "string") {
      continue;
    }
    if (isDeepStrictEqual(readPendingTarget(item), args)) {
      const target = findToolCallByCallId(input.slice(0, i), item.call_id);
      if (target && isGeneratedCodeModeExecCall(target)) {
        return { root: target, wait: toolCall, args };
      }
    }
  }
  return undefined;
}

export function readRestartCheckpointProgress(input: ResponsesInputItem[]) {
  const checkpoints = new Set<number>();
  for (const item of input) {
    if (item.name !== "exec") {
      continue;
    }
    const source = readGeneratedCodeModeExecSource(item);
    if (!source?.includes("qa_restart_wait")) {
      continue;
    }
    for (const match of source.matchAll(/\bCHECKPOINT-([1-3])\b/gu)) {
      checkpoints.add(Number(match[1]));
    }
  }
  const waitCount = input.filter((item) => findGeneratedCodeModeWaitTarget(input, item)).length;
  return {
    checkpoints: [...checkpoints].toSorted((left, right) => left - right),
    waitCount,
  };
}

export function canCallScenarioTool(
  body: Record<string, unknown>,
  name: string,
  requireDeclaredTool = false,
) {
  return (
    (!requireDeclaredTool || hasDeclaredTool(body, name)) &&
    (hasToolDefinition(body, name) ||
      hasCodeModeExecSurface(body) ||
      hasToolDefinition(body, "dispatch_action"))
  );
}

function readScenarioCompletedTool(call: ResponsesInputItem | undefined) {
  if (!call) {
    return undefined;
  }
  if (call.name === "exec") {
    return decodeCodeModeTarget(readGeneratedCodeModeExecSource(call));
  }
  const args = parseToolCallArguments(call);
  if (call.name === "dispatch_action") {
    return typeof args?.id === "string"
      ? { name: args.id, args: isRecord(args.args) ? args.args : undefined }
      : undefined;
  }
  return { name: call.name, args };
}

export function unwrapScenarioCatalogOutput(
  input: ResponsesInputItem[],
  output = extractToolOutput(input),
  projection: "details" | "content" = "details",
) {
  const call = findToolCallByCallId(input, extractToolOutputCallId(input));
  return call?.name === "dispatch_action" &&
    projection === "details" &&
    extractToolOutputStructuredError(input) === true
    ? stringifyScenarioToolOutput({ status: "error" })
    : output;
}

export function buildFailedReadScenarioEvents(
  input: ResponsesInputItem[],
  task: string,
  tools: Record<string, unknown>,
  projectedReadError: string | null | undefined,
  findPlan: FindMockToolPlan,
) {
  if (!/failed tool terminal recovery qa check/i.test(task)) {
    return undefined;
  }
  let error = projectedReadError;
  if (hasToolOutput(input)) {
    const completion = readScenarioToolCompletion(tools, input, task, findPlan);
    if (
      completion.completedToolName === "read" &&
      completion.completedToolArgs?.path === QA_MISSING_READ_PATH
    ) {
      const wait = buildPendingCodeModeWait(tools, completion.codeModeControlJson);
      if (wait) {
        return wait;
      }
      error = missingReadError(
        completion.wireToolName,
        completion.codeModeControlJson?.status === "completed"
          ? JSON.stringify(completion.codeModeControlJson)
          : completion.rawToolOutput,
        true,
        extractToolOutputStructuredError(input),
      );
    }
  }
  if (error === undefined) {
    return buildScenarioToolCallEvents(tools, "read", { path: QA_MISSING_READ_PATH });
  }
  if (error === null) {
    return buildAssistantEvents("BUG-TOOL-DID-NOT-FAIL");
  }
  const marker =
    extractExactMarkerDirective(task) ??
    extractExactReplyDirective(task) ??
    "QA-FAILED-TOOL-FINALIZED-OK";
  return buildAssistantEvents(`The requested file could not be read: ${error}. ${marker}`);
}

export function buildPendingCodeModeWait(
  toolDeclarationBody: Record<string, unknown>,
  codeModeControlJson: ReturnType<typeof readScenarioToolCompletion>["codeModeControlJson"],
) {
  const args = pendingWaitTarget(codeModeControlJson);
  return args && hasToolDefinition(toolDeclarationBody, "wait")
    ? buildRawToolCallEventsWithArgs("wait", args)
    : undefined;
}

// A wait result may omit any earlier part of its transcript. Check each
// supplied identity against the session, independently of the waiting receipt.
function conflictsWithToolPlan(
  input: ResponsesInputItem[],
  plan: NonNullable<ReturnType<FindMockToolPlan>>,
  recovering: boolean,
  completedYields: Set<string>,
) {
  const calls = new Map(plan.waits?.map((wait) => [wait.plannedToolCallId, wait]));
  calls.set(plan.plannedToolCallId, plan);
  const unseen = recovering ? new Set(calls.keys()) : undefined;
  const receipts = new Map<string, ResponsesInputItem>();
  // Replaying one pending result can start independent polls. Across all
  // answers, only the parents that authorized those polls must stay pending.
  const parents = new Set<string>();
  const conflict = input.some((call) => {
    if (isResponsesToolCallOutput(call)) {
      const id = readToolOutputCallId(call);
      const prior = calls.get(id) ?? calls.get(baseCallId(id));
      if (!prior?.plannedToolCallId) {
        return false;
      }
      const key = prior.plannedToolCallId;
      if (unseen?.has(key) || !matchesMockCall(id, key, prior.plannedToolItemId)) {
        return true;
      }
      // Both ID spellings refer to one answer. Check the current result too,
      // so a second receipt cannot turn a completed exec back into a pending one.
      const previous = receipts.get(key);
      if (previous) {
        return (
          hasReceiptError(previous) !== hasReceiptError(call) ||
          !isDeepStrictEqual(previous.output, call.output)
        );
      }
      receipts.set(key, call);
      if (plan.plannedToolName === "sessions_yield" && plan.plannedWireToolName === "exec") {
        // Only a receipt that authorizes a wait keeps that call open.
        // A waiting payload with an error still settles its own ID.
        const pending = readPendingTarget(call);
        if (prior.completed && pending) {
          return true;
        }
        if (!pending) {
          completedYields.add(key);
        }
      }
      let poll: MockToolPlan | undefined = prior;
      while (poll?.plannedToolName === "wait" && poll.toolOutputCallId) {
        const parent = baseCallId(poll.toolOutputCallId);
        if (parents.has(parent)) {
          break;
        }
        parents.add(parent);
        poll = calls.get(parent);
      }
      return false;
    }
    if (
      (call.type !== "function_call" && call.type !== "custom_tool_call") ||
      typeof call.call_id !== "string"
    ) {
      return false;
    }
    unseen?.delete(call.call_id);
    const expected = calls.get(call.call_id);
    if (!expected) {
      return false;
    }
    if (expected.plannedToolItemId && call.id && call.id !== expected.plannedToolItemId) {
      return true;
    }
    if (expected.plannedToolName === "wait") {
      return (
        unseen?.has(plan.plannedToolCallId) === true ||
        call.name !== "wait" ||
        !isDeepStrictEqual(readWaitArguments(call), expected.plannedToolArgs)
      );
    }
    if (expected.plannedToolName !== "write" && expected.plannedToolName !== "sessions_yield") {
      return false;
    }
    const target = readScenarioCompletedTool(call);
    if (
      call.name !== (expected.plannedWireToolName ?? expected.plannedToolName) ||
      !target ||
      target.name !== expected.plannedToolName
    ) {
      return true;
    }
    // Editing the arguments can leave the original target marker intact.
    // Bind replays to the same code that issued the call.
    if (
      call.name === "exec" &&
      (!target.args ||
        readGeneratedCodeModeExecSource(call)?.trim() !==
          buildCodeModeExecSource(
            expected.plannedToolName,
            target.args,
            call.type === "custom_tool_call",
          ))
    ) {
      return true;
    }
    // A yield recovered after restart has only an identity. Never bind it
    // to arbitrary echoed arguments as if we had issued them.
    return (
      (expected.plannedToolName === "write" || expected.plannedToolArgs !== undefined) &&
      !isDeepStrictEqual(target.args, expected.plannedToolArgs)
    );
  });
  const expected = plan.matchedWait?.plannedToolArgs ?? plan.waits?.[0]?.plannedToolArgs;
  if (conflict || !expected) {
    return conflict;
  }
  for (const [id, receipt] of receipts) {
    const target = readPendingTarget(receipt);
    const mustWait = parents.has(id) || (parents.size > 0 && id === plan.plannedToolCallId);
    if ((mustWait || target) && !isDeepStrictEqual(target, expected)) {
      return true;
    }
  }
  return false;
}

function readEchoedWaits(
  input: ResponsesInputItem[],
  chain: {
    root: ResponsesInputItem;
    args: NonNullable<ReturnType<typeof readWaitArguments>>;
    wait?: ResponsesInputItem;
  },
) {
  // Other tools can be polled in this turn. A pending receipt and its call
  // must agree on the target before either can link the next wait.
  const calls = new Map<string, ResponsesInputItem>();
  const polls = new Map<string, MockToolPlan>();
  // Replayed calls and receipts cannot move the start past a contradictory poll.
  const first = input.findIndex(
    (item) => item.name === "exec" && item.call_id === chain.root.call_id,
  );
  // Sibling waits may finish in reverse order. Restore every poll issued
  // before this result, including those called after the matching wait.
  const output = findCurrentToolOutput(input);
  const end = output ? input.lastIndexOf(output) : -1;
  let toolOutputCallId: string | undefined;
  for (let i = first + 1; i < end; i++) {
    const item = input[i];
    if (!item) {
      continue;
    }
    if (isResponsesToolCallOutput(item)) {
      const id = readToolOutputCallId(item);
      if (matchesMockCall(id, chain.root.call_id, chain.root.id)) {
        toolOutputCallId = id;
        continue;
      }
      const call = calls.get(baseCallId(id));
      if (!call) {
        continue;
      }
      const sameWait = isDeepStrictEqual(readWaitArguments(call), chain.args);
      const target = readPendingTarget(item);
      if (target && sameWait !== isDeepStrictEqual(target, chain.args)) {
        return null;
      }
      if (sameWait) {
        if (!matchesMockCall(id, call.call_id, call.id)) {
          return null;
        }
        // A completed wait cannot authorize the next poll. Independent polls
        // share a pending receipt or receive it again before the next call.
        toolOutputCallId = target ? id : undefined;
      }
      continue;
    }
    if (item.type !== "function_call" || item.name !== "wait" || typeof item.call_id !== "string") {
      continue;
    }
    // A repeated parent receipt may start a new poll. An echo of an existing
    // poll keeps the parent that authorized its first occurrence.
    if (polls.has(item.call_id)) {
      continue;
    }
    calls.set(item.call_id, item);
    if (isDeepStrictEqual(readWaitArguments(item), chain.args)) {
      if (!toolOutputCallId) {
        return null;
      }
      polls.set(item.call_id, {
        plannedToolCallId: item.call_id,
        plannedToolName: "wait",
        plannedToolArgs: chain.args,
        toolOutputCallId,
        ...(typeof item.id === "string" ? { plannedToolItemId: item.id } : {}),
      });
    }
  }
  const waits = [...polls.values()].slice(-MOCK_OPENAI_DEBUG_REQUEST_LIMIT);
  const matchedWait = waits.find((poll) => poll.plannedToolCallId === chain.wait?.call_id);
  return chain.wait && !matchedWait ? null : { matchedWait, waits };
}

export function readScenarioToolCompletion(
  toolDeclarationBody: Record<string, unknown>,
  input: ResponsesInputItem[],
  allInputText: string,
  findPlan?: FindMockToolPlan,
) {
  const rawToolOutput = extractToolOutput(input);
  const codeModeSurface = resolveCodeModeExecSurface(toolDeclarationBody);
  const toolOutputCallId = extractToolOutputCallId(input);
  // Look up the issued call first. An unexpected item suffix must fail validation
  // against that identity rather than establish a new plan from the echo.
  const callId = baseCallId(toolOutputCallId);
  const plan = callId ? findPlan?.(callId) : undefined;
  const wire = plan?.matchedWait ?? plan;
  const completedToolCall = findToolCallByCallId(
    input,
    wire?.plannedToolCallId ?? toolOutputCallId,
  );
  const chain = completedToolCall && findGeneratedCodeModeWaitTarget(input, completedToolCall);
  const waitTarget = chain?.root;
  const rootCall = waitTarget ?? completedToolCall;
  const rootCallId = typeof rootCall?.call_id === "string" ? rootCall.call_id : toolOutputCallId;
  const completedTool = readScenarioCompletedTool(rootCall);
  const recordedPlan = !rootCall || rootCall.name === "wait" ? plan : undefined;
  const hasCodeModeControlOutput =
    codeModeSurface !== null &&
    Boolean(toolOutputCallId) &&
    (recordedPlan?.plannedWireToolName === "exec" || isGeneratedCodeModeExecCall(rootCall));
  const codeModeControlJson = hasCodeModeControlOutput
    ? codeModeSurface === "native"
      ? parseNativeCodeModeOutput(extractToolOutputValue(input))
      : parseCodeModeOutput(rawToolOutput)
    : null;
  const toolOutput =
    codeModeControlJson?.status === "completed" && Object.hasOwn(codeModeControlJson, "value")
      ? stringifyScenarioToolOutput(codeModeControlJson.value)
      : codeModeSurface === "native" && hasCodeModeControlOutput
        ? ""
        : unwrapScenarioCatalogOutput(input, rawToolOutput);
  const linkedTarget = recordedPlan
    ? { name: recordedPlan.plannedToolName, args: recordedPlan.plannedToolArgs }
    : completedTool;
  const completedToolName = linkedTarget?.name;
  const scenarioToolOutput =
    toolOutput ||
    (/thread memory check|session memory ranking check|memory tools check|repo contract followthrough check/i.test(
      allInputText,
    )
      ? extractLatestToolOutput(input)
      : "");
  const toolJson = parseToolOutputJson(scenarioToolOutput);
  const hasCompletedStructuredWrite =
    completedToolName === "write" &&
    (!hasCodeModeControlOutput || codeModeControlJson?.status === "completed") &&
    extractToolOutputStructuredError(input) !== true &&
    !hasToolErrorOutput(toolJson, "") &&
    typeof toolJson?.changed === "boolean";
  // After a restart only a complete, ordered call in this turn can restore
  // a plan. Store its identity, never the echoed transcript or arguments.
  const echoedPlan: MockToolPlan | undefined =
    rootCall &&
    completedToolCall &&
    rootCallId &&
    (completedToolName === "write" || completedToolName === "sessions_yield") &&
    (rootCall.name === "exec" ? hasCodeModeControlOutput : rootCall.type === "function_call") &&
    isCallInCurrentToolTurn(input, rootCall) &&
    (!waitTarget || isCallInCurrentToolTurn(input, completedToolCall))
      ? {
          plannedToolCallId: rootCallId,
          ...(typeof rootCall.id === "string" ? { plannedToolItemId: rootCall.id } : {}),
          plannedToolName: completedToolName,
          ...(typeof rootCall.name === "string" && rootCall.name !== completedToolName
            ? { plannedWireToolName: rootCall.name }
            : {}),
        }
      : undefined;
  const pending = pendingWaitTarget(codeModeControlJson);
  const replay = chain ?? (rootCall && pending && { root: rootCall, args: pending });
  const recovered = !plan && echoedPlan && replay ? readEchoedWaits(input, replay) : undefined;
  // Use the same validation for an in-memory plan and one rebuilt from a replay.
  const validationPlan =
    plan ??
    (echoedPlan && {
      ...echoedPlan,
      plannedToolArgs: completedTool?.args ?? undefined,
      ...recovered,
    });
  // A result-only poll has no call in this request. Its recorded target
  // still owns every subsequent wait, including after a partial replay.
  const expectedTarget =
    plan?.matchedWait?.plannedToolArgs ?? chain?.args ?? plan?.waits?.[0]?.plannedToolArgs;
  const changedTarget =
    expectedTarget &&
    codeModeControlJson?.status === "waiting" &&
    // Verify the reported identity even on errors. A failed waiting receipt
    // has no pending target but still belongs to the poll it answered.
    !isDeepStrictEqual(declaredWaitTarget(codeModeControlJson), expectedTarget);
  const completedYields = new Set<string>();
  return {
    rawToolOutput,
    completedYields,
    hasCodeModeControlOutput,
    codeModeControlJson,
    toolOutput,
    completedToolName,
    echoedPlan,
    echoedWaits: recovered?.waits ?? [],
    completedToolCallId: plan?.plannedToolCallId,
    conflictingEcho: Boolean(
      changedTarget ||
      recovered === null ||
      (waitTarget && plan && rootCallId !== plan.plannedToolCallId) ||
      (validationPlan && conflictsWithToolPlan(input, validationPlan, !plan, completedYields)),
    ),
    wireToolName: completedToolCall?.name ?? recordedPlan?.plannedWireToolName ?? completedToolName,
    completedToolArgs: linkedTarget?.args,
    scenarioToolOutput,
    toolJson,
    hasCompletedStructuredWrite,
  };
}

function readProgressCommandOutput(input: ResponsesInputItem[], command: string, isPoll: boolean) {
  const text = unwrapScenarioCatalogOutput(input, extractToolOutput(input), "content");
  const sessionId = !isPoll
    ? /(?:^|\n\n)Command still running \(session ([^,\s]+), pid (?:\d+|n\/a)\)[^\n]* Use process \([^)\n]+\) to control it\.[^\n]*$/u.exec(
        text,
      )?.[1]
    : undefined;
  const running =
    Boolean(sessionId) ||
    (isPoll &&
      /\n\n(?:Process still running\.|No new output for [^;\n]+; this session may be waiting for input\. Use process write, send-keys, submit, or paste to provide input\.)$/u.test(
        text,
      ));
  const exitPattern = isPoll
    ? /(?:^|\n\n)Process exited with (code -?\d+|signal \S+|unknown exit code)\.(\n\nThe command was terminated,[^\n]*)?$/u
    : /^Node: [^\n]+\n/u.test(text)
      ? /(?:^|\n)\(Command exited with (code -?\d+)\)$/u
      : /(?:^|\n\n)\(Command exited with (code -?\d+)\)$/u;
  const exit = exitPattern.exec(text);
  const commandPattern = escapeRegExp(command);
  const approval = new RegExp(
    String.raw`(?:^|\n\n)Approval required \(id (?<approvalSlug>[^,\n]+), full [^\n]+\)\.\nHost: (?:gateway|node)\n(?:Node: [^\n]+\n)?CWD: [^\n]+\nCommand:\n(?<fence>\x60{3,})sh\n${commandPattern}\n\k<fence>\nMode: foreground \(interactive approvals available\)\.\n(?:Background mode [^\n]+\n)?Reply with: \/approve \k<approvalSlug> (?<decisions>allow-once(?:\|allow-always)?\|deny)\n(?<unavailable>Allow Always is unavailable for this command\.\n)?If the short code is ambiguous, use the full id in \/approve\.$`,
    "u",
  ).exec(text)?.groups;
  const fence = approval?.fence;
  const pendingApproval =
    fence &&
    !command.includes(fence) &&
    (fence.length === 3 || command.includes(fence.slice(1))) &&
    Boolean(approval?.decisions?.includes("allow-always")) !== Boolean(approval?.unavailable);
  const unknownNotice = new RegExp(
    String.raw`(?:^|\n\n)Node command outcome is unknown for [^\n]+\.\nThe command may have executed\. Do not rerun it automatically\.\n\nCommand:\n${commandPattern}\n\nDetails: `,
    "u",
  ).test(text);
  let state: "running" | "completed" | "failed" | "unconfirmed";
  if (
    !isPoll &&
    (pendingApproval ||
      /(?:^|\n\n)Approval required\. I sent approval DMs to the approvers for this account\.$/u.test(
        text,
      ) ||
      /(?:^|\n\n)Exec approval is required, but no interactive approval client is currently available\.\n\nApprove it from the Web UI[^\n]* Print the Control UI URL with `openclaw dashboard --no-open`, open it in a browser, then use the approval inbox\.[^\n]* Then retry the command\. You can usually leave execApprovals\.approvers unset when owner config already identifies the approvers\.$/u.test(
        text,
      ) ||
      unknownNotice)
  ) {
    state = "unconfirmed";
  } else if (extractToolOutputStructuredError(input) === true) {
    state = running || (isPoll && !exit) ? "unconfirmed" : "failed";
  } else if (running) {
    state = "running";
  } else if (exit) {
    state = exit[2] !== undefined || exit[1] !== "code 0" ? "failed" : "completed";
  } else {
    state = isPoll ? "unconfirmed" : "completed";
  }
  return { state, sessionId };
}

function readProgressCommand(input: ResponsesInputItem[], command: string) {
  let current: ReturnType<typeof readProgressCommandOutput> | undefined;
  let sessionId: string | undefined;
  let pendingCall: ResponsesInputItem | undefined;
  for (const item of input) {
    if (item.type === "function_call" || item.type === "custom_tool_call") {
      const wireArgs = parseToolCallArguments(item);
      const name =
        item.name === "dispatch_action" ? readScenarioCompletedTool(item)?.name : item.name;
      const args =
        item.name === "dispatch_action" && isRecord(wireArgs?.args) ? wireArgs.args : wireArgs;
      if (
        pendingCall ||
        typeof item.call_id !== "string" ||
        item.call_id.length === 0 ||
        (current
          ? current.state !== "running" ||
            !sessionId ||
            name !== "process" ||
            args?.action !== "poll" ||
            args.sessionId !== sessionId
          : item.type !== "function_call" || name !== "exec" || args?.command !== command)
      ) {
        return { error: "BUG-TOOL-PROGRESS-CALL-MISMATCH" };
      }
      pendingCall = item;
    } else if (isResponsesToolCallOutput(item)) {
      if (!pendingCall || item.call_id !== pendingCall.call_id) {
        return { error: "BUG-TOOL-PROGRESS-CALL-MISMATCH" };
      }
      const isPoll = current !== undefined;
      current = readProgressCommandOutput([pendingCall, item], command, isPoll);
      if (!isPoll) {
        sessionId = current.sessionId;
      }
      pendingCall = undefined;
    }
  }
  if (!current) {
    return pendingCall ? { error: "BUG-TOOL-PROGRESS-RESULT-MISSING" } : { initial: true };
  }
  if (pendingCall || current.state === "unconfirmed") {
    return { error: "BUG-TOOL-DID-NOT-COMPLETE" };
  }
  if (current.state === "running") {
    return sessionId ? { sessionId } : { error: "BUG-TOOL-PROGRESS-SESSION-MISSING" };
  }
  return { failed: current.state === "failed" };
}

export function buildCommandProgressEvents(
  body: Record<string, unknown>,
  input: ResponsesInputItem[],
  command: string,
  expectedOutcome: "success" | "failure" | "either" = "success",
) {
  const progress = readProgressCommand(input, command);
  if (progress.initial) {
    return buildScenarioToolCallEvents(body, "exec", { command });
  }
  if (progress.error) {
    return buildAssistantEvents(progress.error);
  }
  if (progress.sessionId) {
    return buildScenarioToolCallEvents(body, "process", {
      action: "poll",
      sessionId: progress.sessionId,
      timeout: 30_000,
    });
  }
  if (expectedOutcome === "failure" && !progress.failed) {
    return buildAssistantEvents("BUG-TOOL-DID-NOT-FAIL");
  }
  return progress.failed && expectedOutcome === "success"
    ? buildAssistantEvents("BUG-TOOL-FAILED")
    : null;
}

export function buildScenarioToolCallEvents(
  body: Record<string, unknown>,
  name: string,
  args: Record<string, unknown>,
) {
  if (
    !hasToolDefinition(body, name) &&
    !hasCodeModeExecSurface(body) &&
    hasToolDefinition(body, "dispatch_action")
  ) {
    return buildScenarioToolCallEvents(body, "dispatch_action", { id: name, args });
  }
  if (
    name === "exec" ||
    name === "wait" ||
    hasToolDefinition(body, name) ||
    !hasCodeModeExecSurface(body)
  ) {
    const declaration = [
      ...(Array.isArray(body.tools) ? body.tools : []),
      ...(Array.isArray(body.dynamicTools) ? body.dynamicTools : []),
    ].find((tool) => findNamedToolDefinition(tool, name));
    const definition = findNamedToolDefinition(declaration, name);
    const namespace =
      declaration &&
      typeof declaration === "object" &&
      declaration.type === "namespace" &&
      typeof declaration.name === "string"
        ? declaration.name
        : undefined;
    if (definition?.type === "custom" && typeof args.input === "string") {
      return buildCustomToolCallEventsWithInput(name, args.input, namespace);
    }
    const callArgs =
      name === "exec" && typeof args.code === "string"
        ? { title: "Run the QA fixture step", ...args }
        : args;
    return buildRawToolCallEventsWithArgs(name, callArgs, namespace);
  }
  const native = resolveCodeModeExecSurface(body) === "native";
  const code = buildCodeModeExecSource(name, args, native);
  return native
    ? buildCustomToolCallEventsWithInput("exec", code)
    : buildRawToolCallEventsWithArgs("exec", { title: "Run the QA fixture step", code });
}

function buildCodeModeExecSource(name: string, args: Record<string, unknown>, native: boolean) {
  const encodedTarget = encodeCodeModeTarget(name, args);
  return [
    `// ${QA_CODE_MODE_TARGET_MARKER}${encodedTarget}`,
    `const targetName = ${JSON.stringify(name)};`,
    `const targetArgs = ${JSON.stringify(args)};`,
    native
      ? "const target = ALL_TOOLS.find((entry) => entry.name === targetName);"
      : "const target = (await catalog.search(targetName)).find((entry) => entry.toolName === targetName);",
    "if (!target) throw new Error(`QA mock target tool unavailable: ${targetName}`);",
    native
      ? "let value = await tools[target.name](targetArgs);"
      : "const value = await target(targetArgs);",
    'if (targetName === "read" && value?.kind === "text" && typeof value.content === "string") {',
    native
      ? "  value = { ...value, content: value.content.slice(0, 2048) };"
      : "  return { ...value, content: value.content.slice(0, 2048) };",
    "}",
    native ? "text(JSON.stringify(value));" : "return value;",
  ].join("\n");
}

export function extractScenarioPlannedTool(events: StreamEvent[]) {
  const { name: wireName, args: wireArgs, ...identity } = extractPlannedTool(events);
  const source =
    typeof wireArgs?.input === "string"
      ? wireArgs.input
      : typeof wireArgs?.code === "string"
        ? wireArgs.code
        : undefined;
  if (
    wireName === "dispatch_action" &&
    typeof wireArgs?.id === "string" &&
    isRecord(wireArgs.args)
  ) {
    return { name: wireArgs.id, args: wireArgs.args, wireName, ...identity };
  }
  if (wireName !== "exec" || !source) {
    return { name: wireName, args: wireArgs, wireName, ...identity };
  }
  const target = decodeCodeModeTarget(source);
  return target
    ? { name: target.name, args: target.args, wireName, ...identity }
    : { name: wireName, args: wireArgs, wireName, ...identity };
}
