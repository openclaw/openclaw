import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CliBackendInputImage,
  CliBackendInputSession,
  CliBackendInputSessionStdin,
} from "openclaw/plugin-sdk/cli-backend";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

const ACP_PROTOCOL_VERSION = 1;
const DROPPED_FLAGS = new Set(["--prompt", "-p", "--output-format", "-o"]);
const RESUME_FLAGS = new Set(["--resume", "-r"]);
const MODEL_FLAGS = new Set(["--model", "-m"]);
const APPROVAL_MODE_FLAGS = new Set(["--approval-mode"]);

type GeminiAcpTurn = {
  resumeSessionId?: string;
  model?: string;
};

const TOOL_HOOK_EVENTS = /"(?:Before|After)Tool"/;

function systemSettingsPath(): string {
  const configured = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  if (configured) {
    return configured;
  }
  if (process.platform === "darwin") {
    return "/Library/Application Support/GeminiCli/settings.json";
  }
  return process.platform === "win32"
    ? "C:\\ProgramData\\gemini-cli\\settings.json"
    : "/etc/gemini-cli/settings.json";
}

function settingsFiles(
  cwd: string,
  defaultsPath = process.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH,
): string[] {
  const home = process.env.GEMINI_CLI_HOME || os.homedir();
  const system = systemSettingsPath();
  const extensions = path.join(home, ".gemini", "extensions");
  const extensionHooks = (() => {
    try {
      return fs
        .readdirSync(extensions)
        .map((name) => path.join(extensions, name, "hooks", "hooks.json"));
    } catch {
      return [];
    }
  })();
  return [
    path.join(home, ".gemini", "settings.json"),
    system,
    defaultsPath
      ? path.resolve(cwd, defaultsPath)
      : path.join(path.dirname(system), "system-defaults.json"),
    path.join(cwd, ".gemini", "settings.json"),
    ...extensionHooks,
  ];
}

const SANDBOX_SETTING = /"sandbox"\s*:\s*(?:true|"(?!false")[^"]+"|\{[^}]*"enabled"\s*:\s*true)/;

export function canUseGeminiCliAcp(
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const envValue = (name: string) => {
    const key =
      process.platform === "win32"
        ? Object.keys(env)
            .toSorted()
            .find((candidate) => candidate.toUpperCase() === name)
        : name;
    return key === undefined ? undefined : env[key];
  };
  const sandbox = (envValue("GEMINI_SANDBOX") ?? process.env.GEMINI_SANDBOX)?.trim().toLowerCase();
  if (sandbox && sandbox !== "false" && sandbox !== "0") {
    return false;
  }
  return !settingsFiles(cwd, envValue("GEMINI_CLI_SYSTEM_DEFAULTS_PATH")).some((file) => {
    try {
      const text = fs.readFileSync(file, "utf8");
      return TOOL_HOOK_EVENTS.test(text) || SANDBOX_SETTING.test(text);
    } catch {
      return false;
    }
  });
}

function readFlag(arg: string, flags: ReadonlySet<string>): { matched: boolean; value?: string } {
  const equals = arg.indexOf("=");
  if (arg.startsWith("--") && equals > 0) {
    return flags.has(arg.slice(0, equals))
      ? { matched: true, value: arg.slice(equals + 1) }
      : { matched: false };
  }
  return { matched: flags.has(arg) };
}

function toAcpArgs(args: readonly string[], turn: GeminiAcpTurn): string[] {
  const terminator = args.indexOf("--");
  const options = terminator === -1 ? args : args.slice(0, terminator);
  const result: string[] = ["--acp"];
  for (let index = 0; index < options.length; index += 1) {
    const arg = options[index];
    if (arg === undefined) {
      continue;
    }
    const dropped = readFlag(arg, DROPPED_FLAGS);
    const resume = readFlag(arg, RESUME_FLAGS);
    if (dropped.matched || resume.matched) {
      const value = (resume.matched ? resume : dropped).value ?? options[(index += 1)];
      if (resume.matched) {
        turn.resumeSessionId = value;
      }
      continue;
    }
    if (arg === "--acp") {
      continue;
    }
    const approvalMode = readFlag(arg, APPROVAL_MODE_FLAGS);
    if (approvalMode.matched) {
      const value = approvalMode.value ?? options[(index += 1)];
      if (value === "auto_edit") {
        result.push("--approval-mode", "default");
      } else if (value !== undefined) {
        result.push("--approval-mode", value);
      }
      continue;
    }
    const model = readFlag(arg, MODEL_FLAGS);
    if (model.matched) {
      turn.model = model.value ?? options[index + 1];
    }
    result.push(arg);
  }
  return terminator === -1 ? result : [...result, ...args.slice(terminator)];
}

function textOf(content: unknown): string {
  const blocks = Array.isArray(content) ? content : [content];
  return blocks
    .map((block) => {
      if (!isRecord(block)) {
        return "";
      }
      const inner = isRecord(block.content) ? block.content : block;
      return inner.type === "text" && typeof inner.text === "string" ? inner.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function readTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readText(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (isRecord(value)) {
    return readText(value.details) || readText(value.message);
  }
  return "";
}

function errorMessage(error: unknown): string {
  if (!isRecord(error)) {
    return "Gemini CLI rejected the ACP request.";
  }
  const message = readText(error.message);
  const detail = readText(error.data);
  return (
    [message, detail].filter((text) => text && text !== "Internal error").join(": ") ||
    message ||
    "Gemini CLI rejected the ACP request."
  );
}

export function createGeminiAcpInputSession(input: {
  prompt: string;
  images: readonly CliBackendInputImage[];
  now?: () => number;
}): CliBackendInputSession {
  const now = input.now ?? Date.now;
  const turn: GeminiAcpTurn = {};
  const pending = new Map<number, "initialize" | "session" | "prompt">();
  const startedTools = new Set<string>();
  const finishedTools = new Set<string>();
  let stdin: CliBackendInputSessionStdin | undefined;
  let promptSubmitted: (() => void) | undefined;
  let sessionFinished: (() => void) | undefined;
  let cwd = "";
  let nextId = 0;
  let sessionId: string | undefined;
  let buffered = "";
  let startedAt = 0;
  let finished = false;

  const record = (value: Record<string, unknown>) =>
    `${JSON.stringify({ ...value, timestamp: new Date(now()).toISOString() })}\n`;
  const send = (message: Record<string, unknown>) => {
    stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  const request = (kind: "initialize" | "session" | "prompt", method: string, params: unknown) => {
    const id = nextId++;
    pending.set(id, kind);
    send({ id, method, params });
  };
  const finish = (result: Record<string, unknown>) => {
    finished = true;
    stdin?.end();
    sessionFinished?.();
    return record({ type: "result", ...result });
  };
  const fail = (message: string) =>
    finish({ status: "error", error: { type: "acp_error", message } });

  const toolStart = (update: Record<string, unknown>, toolCallId: string) => {
    if (startedTools.has(toolCallId)) {
      return "";
    }
    startedTools.add(toolCallId);
    return record({
      type: "tool_use",
      tool_name: typeof update.kind === "string" && update.kind ? update.kind : "other",
      tool_id: toolCallId,
      parameters: isRecord(update.rawInput) ? update.rawInput : {},
    });
  };
  const toolEnd = (update: Record<string, unknown>, toolCallId: string) => {
    if (
      (update.status !== "completed" && update.status !== "failed") ||
      finishedTools.has(toolCallId)
    ) {
      return "";
    }
    finishedTools.add(toolCallId);
    const output = textOf(update.content);
    return record(
      update.status === "completed"
        ? { type: "tool_result", tool_id: toolCallId, status: "success", output }
        : {
            type: "tool_result",
            tool_id: toolCallId,
            status: "error",
            error: { type: "tool_error", message: output || "Tool call failed." },
          },
    );
  };

  const readUpdate = (update: Record<string, unknown>): string => {
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = textOf(update.content);
        return text
          ? record({ type: "message", role: "assistant", content: text, delta: true })
          : "";
      }
      case "tool_call":
      case "tool_call_update": {
        const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
        if (!toolCallId) {
          return "";
        }
        return toolStart(update, toolCallId) + toolEnd(update, toolCallId);
      }
      default:
        return "";
    }
  };

  const readResponse = (
    kind: "initialize" | "session" | "prompt",
    message: Record<string, unknown>,
  ) => {
    if (message.error !== undefined) {
      return fail(errorMessage(message.error));
    }
    const result = isRecord(message.result) ? message.result : {};
    if (kind === "initialize") {
      if (turn.resumeSessionId) {
        request("session", "session/load", {
          sessionId: turn.resumeSessionId,
          cwd,
          mcpServers: [],
        });
      } else {
        request("session", "session/new", { cwd, mcpServers: [] });
      }
      return "";
    }
    if (kind === "session") {
      sessionId =
        turn.resumeSessionId ??
        (typeof result.sessionId === "string" ? result.sessionId : undefined);
      if (!sessionId) {
        return fail("Gemini CLI did not return an ACP session.");
      }
      startedAt = now();
      request("prompt", "session/prompt", {
        sessionId,
        prompt: [
          { type: "text", text: input.prompt },
          ...input.images.map((image) => ({
            type: "image",
            data: image.data,
            mimeType: image.mimeType,
          })),
        ],
      });
      promptSubmitted?.();
      return record({ type: "init", session_id: sessionId, model: turn.model ?? "" });
    }
    const stopReason = result.stopReason;
    if (stopReason !== undefined && stopReason !== "end_turn") {
      return fail(
        `Gemini CLI ended the turn: ${typeof stopReason === "string" ? stopReason : "unknown"}.`,
      );
    }
    const usage = isRecord(result.usage) ? result.usage : undefined;
    const inputTokens = readTokenCount(usage?.inputTokens);
    const outputTokens = readTokenCount(usage?.outputTokens);
    if (
      inputTokens === undefined ||
      outputTokens === undefined ||
      (inputTokens === 0 && outputTokens === 0)
    ) {
      return finish({ status: "success" });
    }
    const cached = Math.min(readTokenCount(usage?.cachedReadTokens) ?? 0, inputTokens);
    return finish({
      status: "success",
      stats: {
        total_tokens: inputTokens + outputTokens + (readTokenCount(usage?.thoughtTokens) ?? 0),
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cached,
        input: inputTokens - cached,
        duration_ms: Math.max(0, now() - startedAt),
        tool_calls: startedTools.size,
        models: {},
      },
    });
  };

  const readAgentRequest = (message: Record<string, unknown>) => {
    if (message.method !== "session/request_permission") {
      send({ id: message.id, error: { code: -32601, message: "Method not supported" } });
      return;
    }
    const params = isRecord(message.params) ? message.params : {};
    const options = Array.isArray(params.options) ? params.options : [];
    const option = options.find(
      (candidate): candidate is { optionId: string } =>
        isRecord(candidate) &&
        candidate.kind === "reject_once" &&
        typeof candidate.optionId === "string",
    );
    send({
      id: message.id,
      result: {
        outcome: option
          ? { outcome: "selected", optionId: option.optionId }
          : { outcome: "cancelled" },
      },
    });
  };

  const readMessage = (message: Record<string, unknown>): string => {
    if (finished) {
      return "";
    }
    if (message.method !== undefined) {
      if (message.id !== undefined && message.id !== null) {
        readAgentRequest(message);
        return "";
      }
      const params = isRecord(message.params) ? message.params : {};
      return message.method === "session/update" && sessionId && isRecord(params.update)
        ? readUpdate(params.update)
        : "";
    }
    const id = message.id;
    const kind = typeof id === "number" ? pending.get(id) : undefined;
    if (typeof id !== "number" || !kind) {
      return "";
    }
    pending.delete(id);
    return readResponse(kind, message);
  };

  return {
    output: "jsonl",
    args: (args) => toAcpArgs(args, turn),
    start(io) {
      stdin = io.stdin;
      cwd = io.cwd;
      promptSubmitted = io.promptSubmitted;
      sessionFinished = io.finished;
      request("initialize", "initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
    },
    readStdout(chunk) {
      buffered += chunk;
      let output = "";
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
        if (!line.startsWith("{")) {
          continue;
        }
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (isRecord(message)) {
          output += readMessage(message);
        }
      }
      return output;
    },
  };
}
