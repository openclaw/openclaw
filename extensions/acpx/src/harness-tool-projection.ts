import {
  createAgentHarnessToolCallMessage,
  createAgentHarnessToolResultMessage,
  truncateNativeToolTranscriptText,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  inferToolMetaFromArgs,
  projectAgentToolActivity,
  type EmbeddedRunAttemptResult,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AcpRuntimeEvent } from "../runtime-api.js";

const ACP_TOOL_CALL_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const ACP_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const ACP_ARG_STRING_MAX_CHARS = 8192;
const ACP_ARG_ARRAY_MAX_ITEMS = 64;
const ACP_ARG_OBJECT_MAX_KEYS = 64;
const ACP_ARG_MAX_DEPTH = 4;

export type AcpToolCallEventInput = Extract<AcpRuntimeEvent, { type: "tool_call" }> & {
  locations?: Array<{ path?: string | null; line?: number | null }>;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown[];
};

export type AcpToolProjectionStatus = "running" | "completed" | "failed" | "cancelled" | "unknown";

export type NormalizedAcpToolIdentity = {
  name: string;
  args: Record<string, unknown>;
  commandBearing: boolean;
};

export type AcpToolStreamEvent =
  | { stream: "tool"; data: Record<string, unknown> }
  | { stream: "item"; data: Record<string, unknown> };

type AcpToolCallMessageAttribution = Parameters<typeof createAgentHarnessToolCallMessage>[0];
type AcpTranscriptToolCallMessage = ReturnType<typeof createAgentHarnessToolCallMessage>;
type AcpTranscriptToolResultMessage = ReturnType<typeof createAgentHarnessToolResultMessage>;

export type AcpTranscriptToolEntry = {
  idempotencyKey: string;
  message:
    | AcpTranscriptToolCallMessage
    | (AcpTranscriptToolResultMessage & {
        __openclaw?: {
          toolOutput?: {
            source: "execution";
            modelInput: "unverified";
            outcome?: "unknown";
          };
        };
      });
};

type TrackedAcpToolCall = {
  toolCallId: string;
  startedAt: number;
  endedAt: number;
  kind?: AcpToolCallEventInput["kind"];
  title?: string;
  rawInput?: unknown;
  locations?: AcpToolCallEventInput["locations"];
  rawOutput?: unknown;
  content?: unknown[];
  rawStatus?: string;
  lastEventText?: string;
  normalizedStatus: AcpToolProjectionStatus;
  isError: boolean;
  outcomeUnknown: boolean;
  terminalObserved: boolean;
  reconciled: boolean;
  startEmitted: boolean;
  lastStartArgsJson?: string;
  lastStartName?: string;
  lastUpdateSig?: string;
  lastResultSig?: string;
  identity: NormalizedAcpToolIdentity;
  meta?: string;
  resultText: string;
  resultDetails: Record<string, unknown>;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function sanitizeArgValue(value: unknown, depth = 0): unknown {
  if (value == null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "string") {
    return value.length > ACP_ARG_STRING_MAX_CHARS
      ? `${value.slice(0, ACP_ARG_STRING_MAX_CHARS)}...(truncated)`
      : value;
  }
  if (depth >= ACP_ARG_MAX_DEPTH) {
    return typeof value === "object" ? "[truncated]" : String(value);
  }
  if (Array.isArray(value)) {
    return value.slice(0, ACP_ARG_ARRAY_MAX_ITEMS).map((item) => sanitizeArgValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
        continue;
      }
      if (count >= ACP_ARG_OBJECT_MAX_KEYS) {
        break;
      }
      out[key] = sanitizeArgValue(entry, depth + 1);
      count += 1;
    }
    return out;
  }
  return String(value);
}

function sanitizeArgRecord(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const sanitized = sanitizeArgValue(value);
  return isPlainRecord(sanitized) ? sanitized : {};
}

function readFirstStringField(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!record) {
    return undefined;
  }
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return undefined;
}

function readFirstStringArrayField(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string[] | undefined {
  if (!record) {
    return undefined;
  }
  for (const key of keys) {
    const value = record[key];
    if (!Array.isArray(value)) {
      continue;
    }
    const items = value.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
    if (items.length > 0) {
      return items;
    }
  }
  return undefined;
}

function sanitizeAcpToolName(raw: string, fallbackPrefix = "acp_"): string {
  let cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_.:-]+/g, "_")
    .replace(/^[_.:-]+|[_.:-]+$/g, "");
  if (!cleaned) {
    return "acp_tool";
  }
  if (!/^[A-Za-z]/.test(cleaned)) {
    cleaned = `${fallbackPrefix}${cleaned}`;
  }
  return cleaned.slice(0, 80);
}

function extractLocationPath(locations: AcpToolCallEventInput["locations"]): string | undefined {
  if (!Array.isArray(locations)) {
    return undefined;
  }
  for (const loc of locations) {
    if (!isPlainRecord(loc)) {
      continue;
    }
    const pathValue = asTrimmedString(loc.path);
    if (pathValue) {
      return pathValue;
    }
  }
  return undefined;
}

function extractFilePath(
  rawRecord: Record<string, unknown> | undefined,
  locations: AcpToolCallEventInput["locations"],
  title: string | undefined,
): string | undefined {
  const direct = readFirstStringField(rawRecord, [
    "path",
    "Path",
    "file_path",
    "filePath",
    "filepath",
    "file",
    "AbsolutePath",
    "TargetFile",
  ]);
  if (direct) {
    return direct;
  }
  const fromLocation = extractLocationPath(locations);
  if (fromLocation) {
    return fromLocation;
  }
  if (title && /^File\s+/i.test(title)) {
    const candidate = title.replace(/^File\s+/i, "").trim();
    if (candidate) {
      return candidate;
    }
  }
  return undefined;
}

export function normalizeAcpToolIdentity(input: {
  kind?: AcpToolCallEventInput["kind"];
  title?: string;
  rawInput?: unknown;
  locations?: AcpToolCallEventInput["locations"];
}): NormalizedAcpToolIdentity {
  const rawRecord = sanitizeArgRecord(input.rawInput);
  const baseArgs: Record<string, unknown> = rawRecord
    ? { ...rawRecord }
    : input.rawInput !== undefined && input.rawInput !== null
      ? { input: sanitizeArgValue(input.rawInput) }
      : {};
  const kind = input.kind;
  const title = input.title;

  const mcpToolName = readFirstStringField(rawRecord, ["ToolName", "toolName", "tool_name"]);
  const mcpServerName = readFirstStringField(rawRecord, [
    "ServerName",
    "serverName",
    "server_name",
  ]);
  const mcpTitleMatch = title?.match(/^MCP Tool\s+([A-Za-z0-9_.:-]+)$/i);
  if ((mcpToolName && (mcpServerName || mcpTitleMatch)) || mcpTitleMatch) {
    const resolvedTool = mcpToolName?.trim() || mcpTitleMatch?.[1]?.trim() || "mcp_tool";
    const resolvedServer = mcpServerName?.trim();
    const rawName =
      resolvedServer && !resolvedTool.includes(".") && !resolvedTool.includes(":")
        ? `${resolvedServer}.${resolvedTool}`
        : resolvedTool.includes(".") || resolvedTool.includes(":")
          ? resolvedTool
          : `mcp.${resolvedTool}`;
    const name = sanitizeAcpToolName(rawName, "mcp.");
    const nested = isPlainRecord(baseArgs.Arguments)
      ? baseArgs.Arguments
      : isPlainRecord(baseArgs.arguments)
        ? baseArgs.arguments
        : undefined;
    const args: Record<string, unknown> = nested
      ? {
          ...nested,
          ...(resolvedServer && !nested.serverName && !nested.ServerName
            ? { serverName: resolvedServer }
            : {}),
          ...(resolvedTool && !nested.toolName && !nested.ToolName
            ? { toolName: resolvedTool }
            : {}),
        }
      : baseArgs;
    return { name, args, commandBearing: false };
  }

  const rawCommand = readFirstStringField(rawRecord, ["command", "CommandLine", "cmd"]);
  const rawProgram = readFirstStringField(rawRecord, ["program"]);
  if (kind === "execute" || rawCommand || rawProgram) {
    const args: Record<string, unknown> = { ...baseArgs };
    let command = rawCommand;
    if (!command && rawProgram) {
      const extraArgs = readFirstStringArrayField(rawRecord, ["args", "arguments"]);
      command = extraArgs ? [rawProgram, ...extraArgs].join(" ") : rawProgram;
    }
    if (!command && title && title !== "tool call") {
      command = title;
    }
    if (command && typeof args.command !== "string") {
      args.command = sanitizeArgValue(command);
    }
    const cwd = readFirstStringField(rawRecord, ["cwd", "Cwd", "workingDirectory", "workdir"]);
    if (cwd && typeof args.cwd !== "string") {
      args.cwd = sanitizeArgValue(cwd);
    }
    return { name: "bash", args, commandBearing: true };
  }

  if (kind === "read") {
    const args: Record<string, unknown> = { ...baseArgs };
    const filePath = extractFilePath(rawRecord, input.locations, title);
    if (filePath && typeof args.path !== "string") {
      args.path = sanitizeArgValue(filePath);
    }
    return { name: "read", args, commandBearing: false };
  }

  if (kind === "edit" || kind === "delete" || kind === "move") {
    const hasWriteContent = Boolean(
      rawRecord && (Object.hasOwn(rawRecord, "Content") || Object.hasOwn(rawRecord, "content")),
    );
    const hasPatchFields = Boolean(
      rawRecord &&
      (Object.hasOwn(rawRecord, "Target") ||
        Object.hasOwn(rawRecord, "Replacement") ||
        Object.hasOwn(rawRecord, "old_string") ||
        Object.hasOwn(rawRecord, "oldText") ||
        Object.hasOwn(rawRecord, "edits") ||
        Object.hasOwn(rawRecord, "Edits")),
    );
    const name = kind === "edit" && hasWriteContent && !hasPatchFields ? "write" : "edit";
    const args: Record<string, unknown> = { ...baseArgs };
    const filePath = extractFilePath(rawRecord, input.locations, title);
    if (filePath && typeof args.path !== "string") {
      args.path = sanitizeArgValue(filePath);
    }
    return { name, args, commandBearing: false };
  }

  if (kind === "search") {
    const isWeb =
      Boolean(readFirstStringField(rawRecord, ["url", "Url", "targetUrl"])) ||
      Boolean(title && /\bweb\b/i.test(title));
    const args: Record<string, unknown> = { ...baseArgs };
    const query = readFirstStringField(rawRecord, ["query", "Query"]);
    if (query && typeof args.query !== "string") {
      args.query = sanitizeArgValue(query);
    }
    const pattern = readFirstStringField(rawRecord, ["pattern", "Pattern"]);
    if (pattern && typeof args.pattern !== "string") {
      args.pattern = sanitizeArgValue(pattern);
    }
    const searchPath = readFirstStringField(rawRecord, ["path", "Path", "SearchPath"]);
    if (searchPath && typeof args.path !== "string") {
      args.path = sanitizeArgValue(searchPath);
    }
    return { name: isWeb ? "web_search" : "search", args, commandBearing: false };
  }

  if (kind === "fetch") {
    const args: Record<string, unknown> = { ...baseArgs };
    const url = readFirstStringField(rawRecord, ["url", "Url", "uri", "targetUrl"]);
    if (url && typeof args.url !== "string") {
      args.url = sanitizeArgValue(url);
    }
    return { name: "web_fetch", args, commandBearing: false };
  }

  const runMatch = title?.match(/^Run\s+([A-Za-z][A-Za-z0-9_.:-]{0,79})$/);
  let name: string;
  if (runMatch?.[1]) {
    name = runMatch[1];
  } else if (title && title !== "tool call" && ACP_TOOL_NAME_RE.test(title)) {
    name = title;
  } else if (kind === "think") {
    name = "think";
  } else if (kind === "switch_mode") {
    name = "switch_mode";
  } else if (title && title !== "tool call") {
    name = sanitizeAcpToolName(title, "acp_");
  } else {
    name = "acp_tool";
  }
  const args: Record<string, unknown> = { ...baseArgs };
  if (Object.keys(args).length === 0 && title && title !== "tool call" && title !== name) {
    args.title = sanitizeArgValue(title);
  }
  return {
    name,
    args,
    commandBearing: typeof args.command === "string" && args.command.trim().length > 0,
  };
}

function extractContentBlockText(block: unknown): string | undefined {
  if (!isPlainRecord(block)) {
    return undefined;
  }
  if (block.type === "content") {
    return extractContentBlockText(block.content);
  }
  if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
    return block.text;
  }
  if (block.type === "diff") {
    const diffPath = asTrimmedString(block.path) || "file";
    return `diff ${diffPath}`;
  }
  if (block.type === "terminal") {
    const terminalId = asTrimmedString(block.terminalId) || asTrimmedString(block.id);
    return terminalId ? `[terminal] ${terminalId}` : "[terminal]";
  }
  if (block.type === "resource" && isPlainRecord(block.resource)) {
    if (typeof block.resource.text === "string" && block.resource.text.trim()) {
      return block.resource.text;
    }
    return asTrimmedString(block.resource.uri);
  }
  if (block.type === "resource_link") {
    return (
      asTrimmedString(block.title) || asTrimmedString(block.name) || asTrimmedString(block.uri)
    );
  }
  if (block.type === "audio") {
    return `[audio] ${asTrimmedString(block.mimeType) || "audio"}`;
  }
  return undefined;
}

function extractToolOutputText(
  tracked: TrackedAcpToolCall,
  label: string,
  options?: { includeEventTextFallback?: boolean },
): string {
  const contentParts: string[] = [];
  if (Array.isArray(tracked.content)) {
    for (const item of tracked.content) {
      const text = extractContentBlockText(item);
      if (text) {
        contentParts.push(text);
      }
    }
  }
  let raw = contentParts.join("\n").trim();
  if (!raw && tracked.rawOutput !== undefined && tracked.rawOutput !== null) {
    if (typeof tracked.rawOutput === "string") {
      raw = tracked.rawOutput;
    } else if (typeof tracked.rawOutput === "number" || typeof tracked.rawOutput === "boolean") {
      raw = String(tracked.rawOutput);
    } else if (isPlainRecord(tracked.rawOutput)) {
      const stdout = typeof tracked.rawOutput.stdout === "string" ? tracked.rawOutput.stdout : "";
      const stderr = typeof tracked.rawOutput.stderr === "string" ? tracked.rawOutput.stderr : "";
      if (stdout || stderr) {
        raw = [stdout, stderr ? `stderr:\n${stderr}` : ""].filter(Boolean).join("\n");
      } else {
        raw =
          readFirstStringField(tracked.rawOutput, [
            "output",
            "text",
            "message",
            "error",
            "content",
          ]) ??
          (JSON.stringify(tracked.rawOutput, null, 2) || "");
      }
    } else {
      raw = JSON.stringify(tracked.rawOutput, null, 2) || "";
    }
  }
  if (!raw && options?.includeEventTextFallback !== false) {
    raw = tracked.lastEventText ?? "";
  }
  return raw ? truncateNativeToolTranscriptText(raw, label) : "";
}

function normalizeAcpToolStatus(rawStatus: string | undefined): {
  status: AcpToolProjectionStatus;
  terminal: boolean;
  isError: boolean;
} {
  const normalized = asTrimmedString(rawStatus)?.toLowerCase();
  if (normalized === "failed" || normalized === "error") {
    return { status: "failed", terminal: true, isError: true };
  }
  if (normalized === "cancelled" || normalized === "canceled") {
    return { status: "cancelled", terminal: true, isError: true };
  }
  if (normalized === "completed" || normalized === "done") {
    return { status: "completed", terminal: true, isError: false };
  }
  return { status: "running", terminal: false, isError: false };
}

export function createAcpHarnessToolProjector(params: {
  label: string;
  emitEvent: (event: AcpToolStreamEvent) => Promise<void>;
  syncToolMeta: (meta: EmbeddedRunAttemptResult["toolMetas"][number]) => void;
}) {
  const rawIdToCanonical = new Map<string, string>();
  const usedCanonicalIds = new Set<string>();
  const calls = new Map<string, TrackedAcpToolCall>();
  let unnamedSeq = 0;

  const resolveToolCallId = (rawId: string | undefined): string => {
    const trimmed = typeof rawId === "string" ? rawId.trim() : "";
    if (trimmed) {
      const existing = rawIdToCanonical.get(trimmed);
      if (existing) {
        return existing;
      }
    }
    let base = trimmed
      ? ACP_TOOL_CALL_ID_RE.test(trimmed)
        ? trimmed
        : trimmed
            .replace(/[^A-Za-z0-9_.:-]+/g, "_")
            .replace(/^_+|_+$/g, "")
            .slice(0, 160)
      : "";
    if (!base) {
      base = `acp-tool-${++unnamedSeq}`;
    }
    let candidate = base;
    let suffix = 2;
    while (usedCanonicalIds.has(candidate)) {
      const tail = `_${suffix++}`;
      candidate = `${base.slice(0, 200 - tail.length)}${tail}`;
    }
    usedCanonicalIds.add(candidate);
    if (trimmed) {
      rawIdToCanonical.set(trimmed, candidate);
    }
    return candidate;
  };

  const emitStart = async (tracked: TrackedAcpToolCall): Promise<void> => {
    const isInitialStart = !tracked.startEmitted;
    tracked.startEmitted = true;
    tracked.lastStartArgsJson = JSON.stringify(tracked.identity.args);
    tracked.lastStartName = tracked.identity.name;
    const itemActivity = projectAgentToolActivity({
      toolCallId: tracked.toolCallId,
      name: tracked.identity.name,
      phase: isInitialStart ? "start" : "update",
      args: tracked.identity.args,
      ...(tracked.meta ? { meta: tracked.meta } : {}),
    });
    await params.emitEvent({ stream: "item", data: itemActivity });
    await params.emitEvent({
      stream: "tool",
      data: {
        phase: "start",
        itemId: tracked.toolCallId,
        toolCallId: tracked.toolCallId,
        name: tracked.identity.name,
        args: tracked.identity.args,
        ...(tracked.meta ? { meta: tracked.meta } : {}),
        ...(tracked.identity.commandBearing ? { commandBearing: true } : {}),
      },
    });
  };

  const emitResult = async (tracked: TrackedAcpToolCall): Promise<void> => {
    const { identity, normalizedStatus: status, isError, outcomeUnknown, resultText } = tracked;
    const sig = `${status}|${isError ? "1" : "0"}|${outcomeUnknown ? "1" : "0"}|${identity.name}|${resultText}`;
    if (tracked.lastResultSig === sig) {
      return;
    }
    tracked.lastResultSig = sig;
    const resultPayload = {
      content: [{ type: "text", text: resultText }],
      details: tracked.resultDetails,
    };
    await params.emitEvent({
      stream: "tool",
      data: {
        phase: "result",
        itemId: tracked.toolCallId,
        toolCallId: tracked.toolCallId,
        name: identity.name,
        args: identity.args,
        status,
        isError,
        ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
        result: resultPayload,
        output: resultText,
        ...(tracked.meta ? { meta: tracked.meta } : {}),
        ...(identity.commandBearing ? { commandBearing: true } : {}),
      },
    });
    const itemActivity: Record<string, unknown> = {
      ...projectAgentToolActivity({
        toolCallId: tracked.toolCallId,
        name: identity.name,
        phase: "result",
        args: identity.args,
        meta: tracked.meta,
        status: status === "cancelled" || status === "unknown" ? "unknown" : status,
        result: resultPayload,
        isError,
      }),
    };
    await params.emitEvent({ stream: "item", data: itemActivity });
  };

  const finalizeEntryState = (
    tracked: TrackedAcpToolCall,
    normalizedStatus: AcpToolProjectionStatus,
    options: { isError: boolean; observedTerminal: boolean },
  ): void => {
    const outcomeUnknown = normalizedStatus === "unknown";
    tracked.normalizedStatus = normalizedStatus;
    tracked.isError = options.isError;
    tracked.outcomeUnknown = outcomeUnknown;
    if (options.observedTerminal) {
      tracked.terminalObserved = true;
    } else {
      tracked.reconciled = true;
    }
    tracked.endedAt = Date.now();
    const extracted = extractToolOutputText(tracked, params.label, {
      includeEventTextFallback: !outcomeUnknown,
    });
    const fallbackText = outcomeUnknown
      ? `${params.label} did not report a terminal outcome for ${tracked.identity.name}.`
      : `${tracked.identity.name} ${normalizedStatus}`;
    tracked.resultText = extracted || fallbackText;
    const rawError = isPlainRecord(tracked.rawOutput)
      ? readFirstStringField(tracked.rawOutput, ["error", "message"])
      : undefined;
    const errorSummary = outcomeUnknown
      ? `${params.label} did not report a terminal outcome for ${tracked.identity.name}.`
      : options.isError
        ? rawError || extracted.split("\n")[0]?.slice(0, 240) || fallbackText
        : undefined;
    tracked.resultDetails = {
      status: normalizedStatus,
      ...(outcomeUnknown
        ? {
            outcomeUnknown: true,
            reason: "missing_tool_result",
            openclawSyntheticMissingToolResult: true,
          }
        : {}),
      acp: {
        toolCallId: tracked.toolCallId,
        ...(tracked.kind ? { kind: tracked.kind } : {}),
        ...(tracked.title ? { title: tracked.title } : {}),
        ...(tracked.rawStatus ? { status: tracked.rawStatus } : {}),
      },
      ...(errorSummary ? { error: errorSummary } : {}),
    };
    params.syncToolMeta({
      toolName: tracked.identity.name,
      toolCallId: tracked.toolCallId,
      meta: tracked.meta ?? tracked.lastEventText,
      ...(outcomeUnknown ? {} : { isError: options.isError }),
    });
  };

  return {
    async observeToolCall(event: AcpToolCallEventInput): Promise<void> {
      const toolCallId = resolveToolCallId(event.toolCallId);
      let tracked = calls.get(toolCallId);
      if (!tracked) {
        const now = Date.now();
        tracked = {
          toolCallId,
          startedAt: now,
          endedAt: now,
          normalizedStatus: "running",
          isError: false,
          outcomeUnknown: false,
          terminalObserved: false,
          reconciled: false,
          startEmitted: false,
          identity: { name: "acp_tool", args: {}, commandBearing: false },
          resultText: "",
          resultDetails: { status: "running" },
        };
        calls.set(toolCallId, tracked);
      }

      if (event.kind && (event.kind !== "other" || !tracked.kind)) {
        tracked.kind = event.kind;
      }
      const incomingTitle = asTrimmedString(event.title);
      if (incomingTitle && (incomingTitle !== "tool call" || !tracked.title)) {
        tracked.title = incomingTitle;
      }
      if (
        event.rawInput !== undefined &&
        event.rawInput !== null &&
        (!isPlainRecord(event.rawInput) ||
          Object.keys(event.rawInput).length > 0 ||
          tracked.rawInput === undefined)
      ) {
        tracked.rawInput = event.rawInput;
      }
      if (Array.isArray(event.locations) && event.locations.length > 0) {
        tracked.locations = event.locations;
      }
      if (Array.isArray(event.content) && event.content.length > 0) {
        tracked.content = event.content;
      } else if (event.rawOutput !== undefined) {
        tracked.content = undefined;
      }
      if (event.rawOutput !== undefined) {
        tracked.rawOutput = event.rawOutput;
      }
      if (typeof event.status === "string" && event.status.trim()) {
        tracked.rawStatus = event.status.trim();
      }
      if (typeof event.text === "string" && event.text.trim()) {
        tracked.lastEventText = event.text.trim();
      }

      const identity = normalizeAcpToolIdentity(tracked);
      tracked.identity = identity;
      const meta = inferToolMetaFromArgs(identity.name, identity.args) ?? tracked.lastEventText;
      tracked.meta = meta;

      const statusInfo = normalizeAcpToolStatus(tracked.rawStatus);
      if (!statusInfo.terminal) {
        params.syncToolMeta({
          toolName: identity.name,
          toolCallId,
          meta: meta ?? tracked.lastEventText,
        });
        if (!tracked.startEmitted) {
          await emitStart(tracked);
          return;
        }
        const argsJson = JSON.stringify(identity.args);
        const enrichedArgs =
          tracked.lastStartName !== identity.name || tracked.lastStartArgsJson !== argsJson;
        if (enrichedArgs) {
          await emitStart(tracked);
          return;
        }
        const partialText = extractToolOutputText(tracked, params.label);
        const updateSig = `${partialText}|${meta ?? ""}`;
        if (partialText && tracked.lastUpdateSig !== updateSig) {
          tracked.lastUpdateSig = updateSig;
          await params.emitEvent({
            stream: "tool",
            data: {
              phase: "update",
              itemId: toolCallId,
              toolCallId,
              name: identity.name,
              partialResult: { content: [{ type: "text", text: partialText }] },
              ...(meta ? { meta } : {}),
            },
          });
          await params.emitEvent({
            stream: "item",
            data: projectAgentToolActivity({
              toolCallId,
              name: identity.name,
              phase: "update",
              args: identity.args,
              ...(meta ? { meta } : {}),
            }),
          });
        }
        return;
      }

      finalizeEntryState(tracked, statusInfo.status, {
        isError: statusInfo.isError,
        observedTerminal: true,
      });
      if (!tracked.startEmitted) {
        await emitStart(tracked);
      }
      await emitResult(tracked);
    },

    async reconcileRemaining(options: { cancelled: boolean; denied: boolean }): Promise<void> {
      for (const tracked of calls.values()) {
        if (tracked.terminalObserved || tracked.reconciled) {
          continue;
        }
        const fallbackStatus: AcpToolProjectionStatus = options.cancelled
          ? "cancelled"
          : options.denied
            ? "failed"
            : "unknown";
        finalizeEntryState(tracked, fallbackStatus, {
          isError: true,
          observedTerminal: false,
        });
        if (!tracked.startEmitted) {
          await emitStart(tracked);
        }
        await emitResult(tracked);
      }
    },

    buildTranscriptMessages(options: {
      requestId: string;
      model: AcpToolCallMessageAttribution;
      onlyObservedTerminal?: boolean;
    }): AcpTranscriptToolEntry[] {
      const entries: AcpTranscriptToolEntry[] = [];
      for (const tracked of calls.values()) {
        if (options.onlyObservedTerminal && !tracked.terminalObserved) {
          continue;
        }
        entries.push({
          idempotencyKey: `${options.requestId}:acp:tool:${tracked.toolCallId}:call`,
          message: createAgentHarnessToolCallMessage(
            options.model,
            {
              id: tracked.toolCallId,
              name: tracked.identity.name,
              arguments: tracked.identity.args,
            },
            tracked.startedAt,
          ),
        });
        const baseResultMessage = createAgentHarnessToolResultMessage(
          {
            id: tracked.toolCallId,
            name: tracked.identity.name,
            text: tracked.resultText,
            isError: tracked.isError,
            details: tracked.resultDetails,
          },
          tracked.endedAt,
        );
        entries.push({
          idempotencyKey: `${options.requestId}:acp:tool:${tracked.toolCallId}:result`,
          message: tracked.outcomeUnknown
            ? {
                ...baseResultMessage,
                __openclaw: {
                  toolOutput: {
                    source: "execution" as const,
                    modelInput: "unverified" as const,
                    outcome: "unknown" as const,
                  },
                },
              }
            : baseResultMessage,
        });
      }
      return entries;
    },

    getObservedTerminalCount(): number {
      let count = 0;
      for (const tracked of calls.values()) {
        if (tracked.terminalObserved) {
          count += 1;
        }
      }
      return count;
    },

    getCount(): number {
      return calls.size;
    },
  };
}
