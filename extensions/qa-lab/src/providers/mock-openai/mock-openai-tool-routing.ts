import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  type MockOpenAiCodeModeExecSurface,
  type FindMockToolPlan,
  type MockScenarioState,
  type MockToolPlan,
  MOCK_OPENAI_DEBUG_REQUEST_LIMIT,
  matchesMockCall,
  type ResponsesInputItem,
  type StreamEvent,
  QA_MISSING_READ_PATH,
  QA_YIELD_REJECTION_ACK_MARKER,
  QA_RESTART_CODE_MODE_WAIT_PROMPT_RE,
  QA_RESTART_RESUME_PROMPT_RE,
  parseJsonObjectBody,
} from "./mock-openai-contracts.js";
import {
  findNamedToolDefinition,
  hasToolErrorOutput,
  hasDeclaredTool,
  hasToolDefinition,
} from "./mock-openai-directives.js";
import { buildAssistantEvents, extractPlannedTool } from "./mock-openai-events.js";
import {
  baseCallId,
  currentRuntimeContextItems,
  extractAllRequestTexts,
  extractLastMatchingUserTurn,
  extractLastUserText,
  extractAllToolOutputText,
  extractFollowthroughEvidenceText,
  hasToolOutput,
  extractToolOutput,
  stringifyFunctionCallOutput,
  extractLatestToolOutput,
  readToolOutputStructuredError,
  extractToolOutputStructuredError,
  readToolOutputState,
  findCurrentToolOutput,
  findToolCallByCallId,
  readToolTurn,
  hasReceiptError,
  isCallInCurrentToolTurn,
  isResponsesToolCallOutput,
  parseCodeModeOutput,
  parseNativeCodeModeOutput,
  parseToolOutputJson,
  readToolOutputCallId,
} from "./mock-openai-input.js";
import { missingReadError, resolveActiveScenarioTask } from "./mock-openai-scenario-task.js";
import { MockResponseStream } from "./mock-openai-stream.js";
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

function parseToolCallArguments(toolCall: ResponsesInputItem): Record<string, unknown> | null {
  if (toolCall.type === "custom_tool_call") {
    return typeof toolCall.input === "string" ? { input: toolCall.input } : null;
  }
  return typeof toolCall.arguments === "string" && toolCall.arguments
    ? parseJsonObjectBody(toolCall.arguments)
    : null;
}

function readGeneratedCodeModeExecSource(toolCall: ResponsesInputItem | undefined) {
  const args = toolCall && parseToolCallArguments(toolCall);
  const source = toolCall?.type === "custom_tool_call" ? args?.input : args?.code;
  return typeof source === "string" ? source : undefined;
}

function execSourceDigest(source: string, native: boolean) {
  return createHash("sha256")
    .update(native ? "custom:" : "function:")
    .update(source.trim())
    .digest("hex");
}

function isGeneratedCodeModeExecCall(toolCall: ResponsesInputItem | undefined) {
  const source = toolCall?.name === "exec" ? readGeneratedCodeModeExecSource(toolCall) : undefined;
  return typeof source === "string" && decodeCodeModeTarget(source) !== null;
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

function readWaitState(control: Record<string, unknown> | null, item?: ResponsesInputItem) {
  if (control?.status !== "waiting") {
    return undefined;
  }
  const target = asWaitArguments(control.cellId, control.runId);
  const failed = hasReceiptError(control) || (item && hasReceiptError(item));
  return { target, pending: failed ? undefined : target };
}

function readWaitReceipt(item: ResponsesInputItem) {
  return readWaitState(
    parseNativeCodeModeOutput(item.output) ??
      parseCodeModeOutput(stringifyFunctionCallOutput(item.output)),
    item,
  );
}

function conflictsWithWaitTarget(
  wait: ReturnType<typeof readWaitState>,
  expected: Record<string, unknown> | undefined,
) {
  return expected !== undefined && wait !== undefined && !isDeepStrictEqual(wait.target, expected);
}

export function selectReplacementTaskInput(
  input: ResponsesInputItem[],
  user: ResponsesInputItem,
  findPlan: FindMockToolPlan,
) {
  const start = input.lastIndexOf(user);
  const context = new Set(currentRuntimeContextItems(input));
  return input.filter((item, index) => {
    if (index === start || context.has(item)) {
      return true;
    }
    if (index <= start || !isResponsesToolCallOutput(item)) {
      return false;
    }
    const id = readToolOutputCallId(item);
    return !findPlan(baseCallId(id)) && !findToolCallByCallId(input, id);
  });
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
  for (let i = input.lastIndexOf(toolCall) - 1; i >= 0; i--) {
    const item = input[i];
    if (!item || !isResponsesToolCallOutput(item)) {
      continue;
    }
    if (isDeepStrictEqual(readWaitReceipt(item)?.pending, args)) {
      const target = findToolCallByCallId(input.slice(0, i), readToolOutputCallId(item));
      if (target && isGeneratedCodeModeExecCall(target)) {
        return { root: target, wait: toolCall, args };
      }
    }
  }
  return undefined;
}

function buildRestartCheckpointSource(nextCheckpoint: number, prompt: string) {
  const encodedTarget = encodeCodeModeTarget("qa_restart_wait", {});
  const holds = ["target({})", 'yield_control("restart checkpoint")'];
  if (nextCheckpoint === 1 && prompt.includes("sleep 30")) {
    holds.unshift('exec({ command: "sleep 30", yieldMs: 60_000 })');
  }
  return [
    `// ${QA_CODE_MODE_TARGET_MARKER}${encodedTarget}`,
    'const target = (await catalog.search("qa_restart_wait")).find((tool) => tool.toolName === "qa_restart_wait");',
    'if (!target) throw new Error("qa_restart_wait unavailable");',
    `await Promise.all([${holds.join(", ")}]);`,
    `return "CHECKPOINT-${nextCheckpoint}";`,
  ].join("\n");
}

export function readRestartCheckpointProgress(input: ResponsesInputItem[]) {
  const count = 3;
  let prompt = "";
  let phase = 1;
  let issued: ResponsesInputItem | undefined;
  let waited = false;
  for (const item of input) {
    if (item.role === "user") {
      const text = extractLastUserText([item]);
      if (QA_RESTART_RESUME_PROMPT_RE.test(text)) {
        if (waited) {
          phase++;
          issued = undefined;
          waited = false;
        }
      } else if (QA_RESTART_CODE_MODE_WAIT_PROMPT_RE.test(text)) {
        prompt = text;
        phase = 1;
        issued = undefined;
        waited = false;
      }
    } else if (
      prompt &&
      item.name === "exec" &&
      readScenarioCompletedTool(item)?.name === "qa_restart_wait"
    ) {
      if (
        phase > count ||
        item.type !== "function_call" ||
        typeof item.call_id !== "string" ||
        !item.call_id ||
        readGeneratedCodeModeExecSource(item)?.trim() !==
          buildRestartCheckpointSource(phase, prompt) ||
        (issued && issued.call_id !== item.call_id)
      ) {
        return undefined;
      }
      issued ??= item;
    } else if (
      issued &&
      item.name === "wait" &&
      findGeneratedCodeModeWaitTarget(input, item)?.root === issued
    ) {
      waited = true;
    }
  }
  if (!prompt || issued) {
    return undefined;
  }
  return phase > count ? { complete: true } : { code: buildRestartCheckpointSource(phase, prompt) };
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

function scenarioToolDefinition(body: Record<string, unknown>, name: string) {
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
  return { definition, namespace };
}

function toolNamespace(value: unknown) {
  return value === "" || value === "functions" ? undefined : value;
}

function readScenarioCompletedTool(call: ResponsesInputItem | undefined) {
  if (typeof call?.name !== "string") {
    return undefined;
  }
  const args = parseToolCallArguments(call);
  if (
    call.name === "exec" &&
    (call.type === "custom_tool_call" || typeof args?.code === "string")
  ) {
    return decodeCodeModeTarget(readGeneratedCodeModeExecSource(call));
  }
  if (call.name === "dispatch_action") {
    return typeof args?.id === "string"
      ? { name: args.id, args: isRecord(args.args) ? args.args : undefined }
      : undefined;
  }
  return { name: call.name, args };
}

export function unwrapScenarioCatalogOutput(
  input: ResponsesInputItem[],
  item = findCurrentToolOutput(input),
  output = stringifyFunctionCallOutput(item?.output),
) {
  const call = findToolCallByCallId(input, readToolOutputCallId(item));
  return call?.name === "dispatch_action" && readToolOutputStructuredError(item) === true
    ? stringifyScenarioToolOutput({ status: "error" })
    : output;
}

export function buildFailedReadScenarioEvents(
  input: ResponsesInputItem[],
  marker: string | undefined,
  tools: Record<string, unknown>,
  projectedReadError: string | null | undefined,
  completion: ReturnType<typeof readScenarioToolCompletion>,
) {
  if (!marker) {
    return undefined;
  }
  let error = projectedReadError;
  if (hasToolOutput(input)) {
    if (
      completion.completedToolName === "read" &&
      completion.completedToolArgs?.path === QA_MISSING_READ_PATH
    ) {
      if (completion.codeModeControlJson?.status === "waiting") {
        return undefined;
      }
      error = missingReadError(
        completion.wireToolName,
        completion.codeModeControlJson?.status === "completed"
          ? JSON.stringify(completion.codeModeControlJson)
          : completion.rawToolOutput,
        true,
        completion.toolOutputStructuredError,
      );
    }
  }
  if (error === undefined) {
    return buildScenarioToolCallEvents(tools, "read", { path: QA_MISSING_READ_PATH });
  }
  if (error === null) {
    return buildAssistantEvents("BUG-TOOL-DID-NOT-FAIL");
  }
  return buildAssistantEvents(`The requested file could not be read: ${error}. ${marker}`);
}

export function replayCodeModeWait(
  task: MockScenarioState["task"],
  root: MockToolPlan | undefined,
  completedToolCallId: string,
  receipt: string,
  args: Record<string, unknown> | undefined,
  input: ResponsesInputItem[],
) {
  const parentId = baseCallId(receipt);
  const last = root && task.waits.findLast((wait) => wait.root === root);
  if ((last ?? root)?.plannedToolCallId === parentId) {
    return undefined;
  }
  const prior = task.waits.findLast(
    (wait) =>
      wait.root.plannedToolCallId === completedToolCallId &&
      wait.toolOutputCallId &&
      baseCallId(wait.toolOutputCallId) === parentId,
  );
  if (!args || !prior?.plannedToolCallId || !isDeepStrictEqual(prior.plannedToolArgs, args)) {
    return { events: buildAssistantEvents("") };
  }
  if (findToolCallByCallId(input, prior.plannedToolCallId)) {
    return { events: buildAssistantEvents(""), echoedWaitCallId: prior.plannedToolCallId };
  }
  if (task.waits.some((wait) => wait.root === prior.root && wait.completed)) {
    return { events: buildAssistantEvents("") };
  }
  const stream = new MockResponseStream(`resp_${prior.plannedToolCallId}`);
  stream.tool({
    type: "function_call",
    name: "wait",
    arguments: JSON.stringify(args),
    call_id: prior.plannedToolCallId,
    id: prior.plannedToolItemId ?? `fc_${prior.plannedToolCallId}`,
  });
  return { events: stream.complete(16), wait: prior };
}

function conflictsWithToolPlan(
  input: ResponsesInputItem[],
  plan: NonNullable<ReturnType<FindMockToolPlan>>,
  recovering: ResponsesInputItem | undefined,
  receipts: Map<string, ResponsesInputItem>,
  completedCalls: Map<string, ResponsesInputItem>,
) {
  const calls = new Map<string | undefined, MockToolPlan>();
  const parents = new Set<string>();
  for (const wait of plan.waits ?? []) {
    calls.set(wait.plannedToolCallId, wait);
    if (plan.retired && plan.plannedToolName === "write" && wait.toolOutputCallId) {
      parents.add(baseCallId(wait.toolOutputCallId));
    }
  }
  calls.set(plan.plannedToolCallId, plan);
  const unseen = recovering ? new Set(calls.keys()) : undefined;
  const conflict = input.some((call) => {
    if (isResponsesToolCallOutput(call)) {
      const id = readToolOutputCallId(call);
      const prior = calls.get(id) ?? calls.get(baseCallId(id));
      if (!prior?.plannedToolCallId) {
        return false;
      }
      const key = prior.plannedToolCallId;
      if (
        recovering &&
        key === plan.plannedToolCallId &&
        ((call.type === "custom_tool_call_output") !== (recovering.type === "custom_tool_call") ||
          (typeof call.name === "string" && call.name !== recovering.name))
      ) {
        return true;
      }
      if (unseen?.has(key) || !matchesMockCall(id, key, prior.plannedToolItemId)) {
        return true;
      }
      const previous = receipts.get(key);
      if (previous) {
        return (
          hasReceiptError(previous) !== hasReceiptError(call) ||
          !isDeepStrictEqual(previous.output, call.output)
        );
      }
      receipts.set(key, call);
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
    if (
      recovering &&
      expected === plan &&
      (call.type !== recovering.type ||
        toolNamespace(call.namespace) !== toolNamespace(recovering.namespace))
    ) {
      return true;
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
    if (
      expected.plannedWireToolName !== "exec" &&
      !recovering &&
      expected.plannedToolName !== "write" &&
      !(expected.plannedToolName === "read" && expected.readReply?.handoff) &&
      expected.plannedToolName !== "sessions_yield"
    ) {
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
    if (
      call.name === "exec" &&
      (expected.plannedWireToolName === "exec" || isGeneratedCodeModeExecCall(call))
    ) {
      const source = readGeneratedCodeModeExecSource(call);
      const native = call.type === "custom_tool_call";
      if (!source || !target.args) {
        return true;
      }
      const matches = expected.plannedExecDigest
        ? execSourceDigest(source, native) === expected.plannedExecDigest
        : target.name === "qa_restart_wait"
          ? !native &&
            source.trim() ===
              readRestartCheckpointProgress(input.slice(0, input.indexOf(recovering ?? call)))?.code
          : source.trim() === buildCodeModeExecSource(target.name, target.args, native);
      if (!matches) {
        return true;
      }
    }
    return (
      (expected.plannedToolName === "write" || expected.plannedToolArgs !== undefined) &&
      !isDeepStrictEqual(target.args, expected.plannedToolArgs)
    );
  });
  const expected = plan.matchedWait?.plannedToolArgs ?? plan.waits?.[0]?.plannedToolArgs;
  if (conflict || (!expected && plan.plannedWireToolName !== "exec")) {
    return conflict;
  }
  for (const [id, receipt] of receipts) {
    const wait = readWaitReceipt(receipt);
    if (conflictsWithWaitTarget(wait, expected)) {
      return true;
    }
    const pending = wait?.pending;
    const mustWait = parents.has(id) || (parents.size > 0 && id === plan.plannedToolCallId);
    if (mustWait && !pending) {
      return true;
    }
    if (pending && calls.get(id)?.completed) {
      return true;
    }
    if (!pending) {
      completedCalls.set(id, receipt);
    }
  }
  return false;
}

function readEchoedWaits(
  input: ResponsesInputItem[],
  output: ResponsesInputItem,
  chain: {
    root: ResponsesInputItem;
    args: NonNullable<ReturnType<typeof readWaitArguments>>;
    wait?: ResponsesInputItem;
  },
) {
  const first = input.findIndex(
    (item) => item.name === "exec" && item.call_id === chain.root.call_id,
  );
  const received = input.lastIndexOf(output);
  const end = readWaitReceipt(output)?.pending ? input.length : received;
  const waits: MockToolPlan[] = [];
  const seen = new Set([chain.root.call_id]);
  let parent = chain.root;
  let pendingId: string | undefined;
  for (let i = first + 1; i < end; i++) {
    const item = input[i];
    if (!item) {
      continue;
    }
    if (isResponsesToolCallOutput(item)) {
      const id = readToolOutputCallId(item);
      const receipt = readWaitReceipt(item);
      if (matchesMockCall(id, parent.call_id, parent.id)) {
        pendingId = isDeepStrictEqual(receipt?.pending, chain.args) ? id : undefined;
      } else if (!seen.has(baseCallId(id)) && isDeepStrictEqual(receipt?.target, chain.args)) {
        return null;
      }
      continue;
    }
    if (
      item.type !== "function_call" ||
      item.name !== "wait" ||
      typeof item.call_id !== "string" ||
      seen.has(item.call_id) ||
      !isDeepStrictEqual(readWaitArguments(item), chain.args)
    ) {
      continue;
    }
    if (i > received && !isCallInCurrentToolTurn(input, output, item)) {
      break;
    }
    if (!pendingId) {
      return null;
    }
    waits.push({
      plannedToolCallId: item.call_id,
      plannedToolName: "wait",
      plannedToolArgs: chain.args,
      toolOutputCallId: pendingId,
      ...(typeof item.id === "string" ? { plannedToolItemId: item.id } : {}),
    });
    parent = item;
    seen.add(item.call_id);
    pendingId = undefined;
  }
  const matchedWait =
    chain.wait && waits.findLast((wait) => wait.plannedToolCallId === chain.wait?.call_id);
  if (chain.wait && !matchedWait) {
    return null;
  }
  if (matchedWait !== waits.at(-1)) {
    const id = output && baseCallId(readToolOutputCallId(output));
    if (
      !output ||
      !isDeepStrictEqual(readWaitReceipt(output)?.pending, chain.args) ||
      !waits.some((wait) => wait.toolOutputCallId && baseCallId(wait.toolOutputCallId) === id)
    ) {
      return null;
    }
  }
  return { matchedWait, waits: waits.slice(-MOCK_OPENAI_DEBUG_REQUEST_LIMIT) };
}

function hasIssuedYieldAcknowledgement(
  input: ResponsesInputItem[],
  receipt: ResponsesInputItem | undefined,
  yieldCallId: string,
) {
  if (!receipt) {
    return false;
  }
  for (let i = input.lastIndexOf(receipt) + 1; i < input.length; i++) {
    const call = input[i];
    if (
      !call ||
      (call.type !== "function_call" && call.type !== "custom_tool_call") ||
      typeof call.call_id !== "string" ||
      !call.call_id
    ) {
      continue;
    }
    const target = readScenarioCompletedTool(call);
    if (target?.name === "sessions_yield" && call.call_id !== yieldCallId) {
      return false;
    }
    if (
      target?.name === "message" &&
      target.args?.action === "send" &&
      target.args.message === QA_YIELD_REJECTION_ACK_MARKER &&
      target.args.final === false &&
      isCallInCurrentToolTurn(input, receipt, call)
    ) {
      return true;
    }
  }
  return false;
}

function resolveScenarioToolCall(
  input: ResponsesInputItem[],
  call: ResponsesInputItem | undefined,
) {
  const chain = call && findGeneratedCodeModeWaitTarget(input, call);
  const rootCall = chain?.root ?? call;
  return { chain, rootCall, completedTool: readScenarioCompletedTool(rootCall) };
}

function readDeliveryBeforeLateResult(
  input: ResponsesInputItem[],
  latest: ResponsesInputItem,
  findPlan?: FindMockToolPlan,
) {
  const end = input.lastIndexOf(latest);
  const user = extractLastMatchingUserTurn(input);
  const start = (user?.index ?? -1) + 1;
  if (end <= start) {
    return undefined;
  }
  const id = readToolOutputCallId(latest);
  const tool =
    findPlan?.(id)?.plannedToolName ??
    resolveScenarioToolCall(input, findToolCallByCallId(input, id)).completedTool?.name;
  if (tool && tool !== "read") {
    return undefined;
  }
  const answer = user && resolveActiveScenarioTask(input, findPlan).readDelivery;
  if (user && !answer) {
    return undefined;
  }
  for (let i = end - 1; i >= start; i--) {
    const receipt = input[i];
    if (!receipt || !isResponsesToolCallOutput(receipt)) {
      continue;
    }
    const callId = readToolOutputCallId(receipt);
    const plan = findPlan?.(callId);
    if (plan?.retired) {
      continue;
    }
    if (!user) {
      if (plan?.readReply?.delivery) {
        return receipt;
      }
      continue;
    }
    const call = findToolCallByCallId(input, callId);
    const { rootCall, completedTool } = resolveScenarioToolCall(input, call);
    if (call && (input.lastIndexOf(rootCall ?? call) < start || input.lastIndexOf(call) >= i)) {
      continue;
    }
    const sent = plan?.readReply?.delivery
      ? { name: plan.plannedToolName, args: plan.plannedToolArgs }
      : completedTool;
    if (
      sent?.name === "message" &&
      isDeepStrictEqual(sent.args, { action: "send", message: answer })
    ) {
      return receipt;
    }
  }
  return undefined;
}

export function readScenarioToolCompletion(
  toolDeclarationBody: Record<string, unknown>,
  input: ResponsesInputItem[],
  allInputText: string,
  findPlan?: FindMockToolPlan,
  priorPromptDigest?: string,
  priorWriteId?: string,
) {
  const turn = priorWriteId
    ? {
        output: input.findLast(
          (item) =>
            isResponsesToolCallOutput(item) &&
            findPlan?.(readToolOutputCallId(item))?.plannedToolCallId === priorWriteId,
        ),
        activeCall: undefined,
      }
    : readToolTurn(input, findPlan, priorPromptDigest);
  const delivery =
    !priorWriteId && turn.output
      ? readDeliveryBeforeLateResult(input, turn.output, findPlan)
      : undefined;
  const latest = delivery ?? turn.output;
  const activeCall = delivery ? undefined : turn.activeCall;
  const latestId = readToolOutputCallId(latest);
  const callId = baseCallId(latestId);
  const plan = callId ? findPlan?.(callId) : undefined;
  const wire = plan?.matchedWait ?? plan;
  const completedToolCall = findToolCallByCallId(input, wire?.plannedToolCallId ?? latestId);
  const { chain, rootCall, completedTool } = resolveScenarioToolCall(input, completedToolCall);
  const waitTarget = chain?.root;
  const rootCallId = typeof rootCall?.call_id === "string" ? rootCall.call_id : latestId;
  const recordedPlan = !rootCall || rootCall.name === "wait" ? plan : undefined;
  const codeModeSurface: MockOpenAiCodeModeExecSurface | undefined =
    plan?.plannedWireToolName === "exec"
      ? plan.codeModeExecSurface
      : isGeneratedCodeModeExecCall(rootCall)
        ? rootCall?.type === "custom_tool_call"
          ? "native"
          : "guest"
        : undefined;
  const hasCodeModeControlOutput = Boolean(latestId) && codeModeSurface !== undefined;
  const decodeReceipt = (item: ResponsesInputItem | undefined) => {
    const rawToolOutput = stringifyFunctionCallOutput(item?.output);
    const codeModeControlJson = hasCodeModeControlOutput
      ? codeModeSurface === "native"
        ? parseNativeCodeModeOutput(item?.output)
        : parseCodeModeOutput(rawToolOutput)
      : null;
    return { rawToolOutput, codeModeControlJson };
  };
  const receipt = decodeReceipt(latest);
  const linkedTarget = recordedPlan
    ? { name: recordedPlan.plannedToolName, args: recordedPlan.plannedToolArgs }
    : completedTool;
  const completedToolName = linkedTarget?.name;
  const currentCall =
    rootCall &&
    completedToolCall &&
    isCallInCurrentToolTurn(input, rootCall, latest) &&
    (!waitTarget || isCallInCurrentToolTurn(input, completedToolCall, latest));
  const wait = readWaitState(receipt.codeModeControlJson, latest);
  const echoedPlan: MockToolPlan | undefined =
    currentCall &&
    rootCallId &&
    (completedToolName === "write" ||
      completedToolName === "sessions_yield" ||
      (!plan && completedToolName && completedToolName !== "wait" && completedTool?.args) ||
      wait?.pending) &&
    (rootCall.name === "exec" && readGeneratedCodeModeExecSource(rootCall) !== undefined
      ? hasCodeModeControlOutput
      : rootCall.type === "function_call" ||
        (rootCall.type === "custom_tool_call" &&
          completedToolName !== "write" &&
          completedToolName !== "sessions_yield"))
      ? {
          plannedToolCallId: rootCallId,
          ...(typeof rootCall.id === "string" ? { plannedToolItemId: rootCall.id } : {}),
          plannedToolName: completedToolName,
          plannedToolArgs: completedTool?.args ?? undefined,
          codeModeExecSurface: codeModeSurface,
          ...(typeof rootCall.name === "string" && rootCall.name !== completedToolName
            ? { plannedWireToolName: rootCall.name }
            : {}),
        }
      : undefined;
  const replay = chain ?? (rootCall && wait?.pending && { root: rootCall, args: wait.pending });
  const recovered =
    !plan && echoedPlan && replay && latest ? readEchoedWaits(input, latest, replay) : undefined;
  const validationPlan = plan ?? (echoedPlan && { ...echoedPlan, ...recovered });
  const declaration =
    !plan && echoedPlan && typeof rootCall?.name === "string" && !hasCodeModeControlOutput
      ? scenarioToolDefinition(toolDeclarationBody, rootCall.name)
      : undefined;
  const receipts = new Map<string, ResponsesInputItem>();
  const completedCalls = new Map<string, ResponsesInputItem>();
  const conflictingEcho = Boolean(
    (activeCall && plan?.retired) ||
    (!delivery && "retiredRead" in turn && turn.retiredRead) ||
    (wait !== undefined &&
      ((plan?.retired && !priorWriteId) || !wait.target || (!plan && !currentCall))) ||
    conflictsWithWaitTarget(wait, chain?.args) ||
    recovered === null ||
    (waitTarget && plan && rootCallId !== plan.plannedToolCallId) ||
    (declaration?.definition &&
      toolNamespace(rootCall?.namespace) !== toolNamespace(declaration.namespace)) ||
    (validationPlan &&
      conflictsWithToolPlan(
        input,
        validationPlan,
        plan ? undefined : rootCall,
        receipts,
        completedCalls,
      )),
  );
  const currentTaskReceipt = plan !== undefined && !plan.retired && !conflictingEcho;
  const terminal =
    wait?.pending && !conflictingEcho && completedCalls.size === 1
      ? completedCalls.values().next().value
      : undefined;
  const output = terminal && isCallInCurrentToolTurn(input, terminal, latest) ? terminal : latest;
  const toolOutputCallId = readToolOutputCallId(output);
  const { rawToolOutput, codeModeControlJson } =
    output === latest ? receipt : decodeReceipt(output);
  const toolOutput =
    codeModeControlJson?.status === "completed" && Object.hasOwn(codeModeControlJson, "value")
      ? stringifyScenarioToolOutput(codeModeControlJson.value)
      : codeModeSurface === "native" && hasCodeModeControlOutput
        ? ""
        : unwrapScenarioCatalogOutput(input, output, rawToolOutput);
  const scenarioToolOutput =
    toolOutput ||
    (/thread memory check|session memory ranking check|memory tools check|repo contract followthrough check/i.test(
      allInputText,
    )
      ? extractLatestToolOutput(input)
      : "");
  const toolJson = parseToolOutputJson(scenarioToolOutput);
  const receiptState =
    completedToolName === "write" || completedToolName === "read" || completedToolName === "message"
      ? readToolOutputState(output, rawToolOutput, completedToolName)
      : undefined;
  const writeState = completedToolName === "write" ? receiptState : undefined;
  const hasCompletedStructuredWrite =
    writeState === "completed" &&
    (!hasCodeModeControlOutput || codeModeControlJson?.status === "completed") &&
    !hasReceiptError(toolJson) &&
    !hasToolErrorOutput(toolJson, "") &&
    typeof toolJson?.changed === "boolean";
  return {
    rawToolOutput,
    toolOutputCallId,
    toolOutputStructuredError: readToolOutputStructuredError(output),
    currentTaskReceipt,
    readReply: currentTaskReceipt ? plan.readReply : undefined,
    taskOrigin:
      activeCall ??
      waitTarget ??
      (plan?.matchedWait && plan.plannedToolCallId
        ? (findToolCallByCallId(input, plan.plannedToolCallId) ??
          input.find(
            (item) =>
              isResponsesToolCallOutput(item) &&
              matchesMockCall(
                readToolOutputCallId(item),
                plan.plannedToolCallId,
                plan.plannedToolItemId,
              ),
          ))
        : completedToolCall) ??
      output,
    completedCalls,
    hasCodeModeControlOutput,
    codeModeExecSurface: codeModeSurface,
    codeModeControlJson,
    pendingWait: completedCalls.size === 0 ? wait?.pending : undefined,
    toolOutput,
    completedToolName,
    yieldAcknowledged:
      completedToolName === "sessions_yield" &&
      !conflictingEcho &&
      hasIssuedYieldAcknowledgement(input, receipts.get(baseCallId(toolOutputCallId)), rootCallId),
    echoedPlan,
    echoedWaits: recovered?.waits ?? [],
    completedToolCallId: plan?.plannedToolCallId,
    conflictingEcho,
    wireToolName: completedToolCall?.name ?? recordedPlan?.plannedWireToolName ?? completedToolName,
    completedToolArgs: linkedTarget?.args,
    scenarioToolOutput,
    toolJson,
    writeState,
    messageReply:
      completedToolName !== "message"
        ? ""
        : receiptState === "queued"
          ? "The previous reply is pending delivery."
          : receiptState === "partial"
            ? "The previous reply was partially delivered. Check the conversation before retrying."
            : receiptState === "failed" ||
                (receiptState !== "settled" && hasToolErrorOutput(toolJson, toolOutput))
              ? "The previous reply could not be delivered."
              : "",
    readState: completedToolName === "read" ? receiptState : undefined,
    hasCompletedStructuredWrite:
      hasCompletedStructuredWrite &&
      (currentTaskReceipt || (!plan && currentCall === true && !conflictingEcho)),
    followthroughEvidence: (includeUserFollowup = true) =>
      includeUserFollowup
        ? extractFollowthroughEvidenceText(input, findPlan)
        : extractAllToolOutputText(input, findPlan),
  };
}

function readProgressCommandOutput(input: ResponsesInputItem[], command: string, isPoll: boolean) {
  const text = extractToolOutput(input);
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
    const { definition, namespace } = scenarioToolDefinition(body, name);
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

export function extractScenarioPlannedTool(
  events: StreamEvent[],
): ReturnType<typeof extractPlannedTool> & { wireName: string | undefined; execDigest?: string } {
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
    ? {
        name: target.name,
        args: target.args,
        wireName,
        execDigest: execSourceDigest(source, typeof wireArgs?.input === "string"),
        ...identity,
      }
    : { name: wireName, args: wireArgs, wireName, ...identity };
}
