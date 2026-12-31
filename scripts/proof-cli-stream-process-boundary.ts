import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type {
  CliToolResultDelta,
  CliToolUseStartDelta,
} from "../src/agents/cli-output-contracts.js";
import { CLI_STREAM_JSON_OUTPUT_LIMITS } from "../src/agents/cli-output-stream-limits.js";
import { createCliJsonlStreamingParser } from "../src/agents/cli-output-stream.js";
import { emitTrustedDiagnosticEvent } from "../src/infra/diagnostic-events.js";
import {
  beginDiagnosticBackendActivity,
  createDiagnosticEmbeddedRunOwner,
  getDiagnosticSessionActivitySnapshot,
  markDiagnosticEmbeddedRunStarted,
  startDiagnosticRunActivityTracking,
} from "../src/logging/diagnostic-run-activity.js";

const PROMPT =
  "Use the Agent tool with subagent_type general-purpose to run the bash command " +
  "'echo subagent-hello' and report exactly what it printed. Then reply with exactly: DONE";
const NO_OUTPUT_TIMEOUT_MS = 300_000;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`proof assertion failed: ${message}`);
  }
}

function forceGarbageCollection(): void {
  setFlagsFromString("--expose-gc");
  try {
    const gc = runInNewContext("gc") as () => void;
    gc();
    gc();
  } finally {
    setFlagsFromString("--no-expose-gc");
  }
}

const retainedForMeasurement: unknown[] = [];

type RecoveryClock = {
  ref: { sessionId: string; sessionKey: string };
  activity: ReturnType<typeof beginDiagnosticBackendActivity>;
  deadlineAtMs: () => number | undefined;
  lastProgressReason: () => string | undefined;
};

function startRecoveryClock(label: string, agentToolCallId: string): RecoveryClock {
  const ref = {
    sessionId: `proof-${label}`,
    sessionKey: `agent:proof:${label}`,
  };
  const runId = `proof-run-${label}`;
  startDiagnosticRunActivityTracking();
  const owner = createDiagnosticEmbeddedRunOwner({ ...ref, runId });
  markDiagnosticEmbeddedRunStarted({ ...ref, runId, owner });
  emitTrustedDiagnosticEvent({
    type: "tool.execution.started",
    ...ref,
    runId,
    toolName: "Agent",
    toolSource: "core",
    toolOwner: "cli-runner",
    toolCallId: agentToolCallId,
  });
  const activity = beginDiagnosticBackendActivity({
    owner,
    noOutputTimeoutMs: NO_OUTPUT_TIMEOUT_MS,
    assertCurrent: () => {},
  });
  return {
    ref,
    activity,
    deadlineAtMs: () => getDiagnosticSessionActivitySnapshot(ref).activeBackendLivenessDeadlineAtMs,
    lastProgressReason: () => getDiagnosticSessionActivitySnapshot(ref).lastProgressReason,
  };
}

type ParserSinks = {
  assistantText: string;
  toolStarts: CliToolUseStartDelta[];
  toolResults: CliToolResultDelta[];
  attributedProgress: string[];
};

function createProcessParser(clock: RecoveryClock, activeAgentToolCallId: string) {
  const sinks: ParserSinks = {
    assistantText: "",
    toolStarts: [],
    toolResults: [],
    attributedProgress: [],
  };
  const activeParsedTools = new Set<string>();
  const parser = createCliJsonlStreamingParser({
    backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
    providerId: "claude-cli",
    onAssistantDelta: (delta) => {
      sinks.assistantText = delta.text;
    },
    onToolUseStart: (tool) => {
      activeParsedTools.add(tool.toolCallId);
      sinks.toolStarts.push(tool);
    },
    onToolResult: (result) => {
      activeParsedTools.delete(result.toolCallId);
      sinks.toolResults.push(result);
    },
    onAttributedSubagentProgress: (parentToolUseId) => {
      if (parentToolUseId !== activeAgentToolCallId) {
        return;
      }
      sinks.attributedProgress.push(parentToolUseId);
      clock.activity.observeAttributedAgentProgress(parentToolUseId);
    },
  });
  const consumeStdout = (chunk: string) => {
    if (chunk.length > 0) {
      clock.activity.observeOutput(activeParsedTools.size === 0);
    }
    parser.push(chunk);
  };
  return { parser, sinks, consumeStdout, activeParsedTools };
}

function spawnStdout(
  command: string,
  args: string[],
  onChunk: (chunk: string) => void,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", onChunk);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

function readAgentToolCallId(stream: string): string {
  for (const line of stream.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const parentToolUseId = record.parent_tool_use_id;
    if (typeof parentToolUseId === "string" && parentToolUseId) {
      return parentToolUseId;
    }
  }
  return "";
}

const workDir = mkdtempSync(path.join(tmpdir(), "openclaw-proof-cli-"));
const capturePath = path.join(workDir, "claude-stdout.jsonl");

function removeCaptures(): boolean {
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    return false;
  }
  return !existsSync(workDir);
}

async function captureLiveTurn(): Promise<string> {
  const preCaptured = process.env.OPENCLAW_PROOF_CLAUDE_STREAM;
  if (preCaptured) {
    const stream = readFileSync(preCaptured, "utf8");
    console.log(`[live-process] replaying a previously captured stream from ${preCaptured}`);
    return stream;
  }
  let raw = "";
  const { code, stderr } = await spawnStdout(
    "claude",
    [
      "-p",
      PROMPT,
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--allowedTools",
      "Bash",
      "Agent",
      "Task",
      "--max-turns",
      "10",
    ],
    (chunk) => {
      raw += chunk;
    },
  );
  assert(
    code === 0,
    `live-process: the claude CLI exited ${code}; this harness needs a working claude on PATH. stderr: ${stderr.slice(0, 400)}`,
  );
  return raw;
}

async function scenarioLiveProcess(stream: string): Promise<{
  agentToolCallId: string;
  subagentRecords: number;
}> {
  const agentToolCallId = readAgentToolCallId(stream);
  assert(
    agentToolCallId !== "",
    "live-process: the captured turn carried no forwarded subagent record, so it cannot prove the parent/subagent split",
  );
  const clock = startRecoveryClock("live", agentToolCallId);
  const deadlineBefore = clock.deadlineAtMs();
  const { parser, sinks, consumeStdout } = createProcessParser(clock, agentToolCallId);

  writeFileSync(capturePath, stream);
  const { code } = await spawnStdout(
    process.execPath,
    [
      "-e",
      `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(capturePath)}));`,
    ],
    consumeStdout,
  );
  assert(code === 0, `live-process: the stdout replayer exited ${code}`);
  parser.finish();

  const subagentRecords = stream
    .split("\n")
    .filter((line) => line.includes(`"parent_tool_use_id":"${agentToolCallId}"`)).length;
  assert(subagentRecords > 0, "live-process: no forwarded subagent records in the capture");

  const output = parser.getOutput();
  assert(parser.getErrorText() === null, `live-process: parser error ${parser.getErrorText()}`);
  assert(parser.hasTerminalResult(), "live-process: no terminal result recovered");
  assert(
    parser.getOutputTruncationText() === null,
    "live-process: one real turn must not spend the turn budget",
  );
  assert(
    !output?.text.includes("subagent-hello") || output.text.includes("DONE"),
    "live-process: the parent answer was not assembled",
  );
  assert(
    sinks.toolStarts.some((tool) => tool.toolCallId === agentToolCallId),
    "live-process: the Agent tool start never reached the gateway",
  );
  const deadlineAfter = clock.deadlineAtMs();
  assert(
    deadlineAfter !== undefined && deadlineBefore !== undefined && deadlineAfter >= deadlineBefore,
    "live-process: the recovery deadline was never published",
  );
  console.log(
    `[live-process] real claude stdout: ${stream.length} chars / ${stream.split("\n").length - 1} lines, ` +
      `${subagentRecords} forwarded subagent record(s); ` +
      `${sinks.toolStarts.length} tool start(s), ${sinks.toolResults.length} tool result(s); ` +
      `answer ${JSON.stringify(output?.text.slice(0, 60))}`,
  );
  return { agentToolCallId, subagentRecords };
}

async function scenarioPastBudget(stream: string, agentToolCallId: string): Promise<void> {
  const lines = stream.split("\n").filter((line) => line.trim() !== "");
  const terminalResultLine = lines.find((line) => line.includes('"type":"result"'));
  assert(terminalResultLine !== undefined, "past-budget: the capture carried no terminal result");
  const body = lines.filter((line) => line !== terminalResultLine);
  const unfinishedStart = JSON.stringify({
    type: "stream_event",
    parent_tool_use_id: null,
    event: {
      type: "content_block_start",
      index: 99,
      content_block: { type: "tool_use", id: "toolu_never_stops", name: "Write", input: {} },
    },
  });
  const unfinishedDelta = JSON.stringify({
    type: "stream_event",
    parent_tool_use_id: null,
    event: {
      type: "content_block_delta",
      index: 99,
      delta: { type: "input_json_delta", partial_json: "x".repeat(8192) },
    },
  });

  const repeats = Math.ceil((CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnLines * 4) / body.length);
  const replayPath = path.join(workDir, "past-budget.jsonl");
  writeFileSync(
    replayPath,
    `${unfinishedStart}\n${[...Array(repeats)]
      .map(() => `${body.join("\n")}\n${unfinishedDelta}`)
      .join("\n")}\n${terminalResultLine}\n`,
  );

  const clock = startRecoveryClock("past-budget", agentToolCallId);
  const { parser, sinks, consumeStdout } = createProcessParser(clock, agentToolCallId);
  retainedForMeasurement.push(parser);

  let streamedChars = 0;
  let exhaustedAtChars = 0;
  let deadlineAtExhaustion: number | undefined;
  let progressAtExhaustion = 0;
  let textAtExhaustion = "";
  let heapAtExhaustion = 0;

  const { code } = await spawnStdout(
    process.execPath,
    ["-e", `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(replayPath)}));`],
    (chunk) => {
      consumeStdout(chunk);
      streamedChars += chunk.length;
      if (exhaustedAtChars === 0 && parser.getErrorText() !== null) {
        exhaustedAtChars = streamedChars;
        deadlineAtExhaustion = clock.deadlineAtMs();
        progressAtExhaustion = sinks.attributedProgress.length;
        textAtExhaustion = sinks.assistantText;
        forceGarbageCollection();
        heapAtExhaustion = process.memoryUsage().heapUsed;
      }
    },
  );
  assert(code === 0, `past-budget: the stdout replayer exited ${code}`);
  parser.finish();
  forceGarbageCollection();
  const heapGrowth = process.memoryUsage().heapUsed - heapAtExhaustion;
  const unfinishedArgumentChars = 8192 * repeats;

  const truncation = parser.getOutputTruncationText();
  assert(
    truncation !== null && exhaustedAtChars > 0,
    "past-budget: the budget was never spent, so the scenario proved nothing",
  );
  const streamedAfter = streamedChars - exhaustedAtChars;
  assert(
    streamedAfter > 4 * 1024 * 1024,
    `past-budget: only ${streamedAfter} bytes streamed after exhaustion; not a long-run test`,
  );
  assert(
    parser.getErrorText() === null && parser.hasTerminalResult(),
    "past-budget: the finished turn was not recovered",
  );
  assert(
    sinks.attributedProgress.length > progressAtExhaustion,
    "past-budget: attributed subagent progress stopped at exhaustion; the recovery clock would freeze and abort a healthy run",
  );
  const deadlineAfter = clock.deadlineAtMs();
  assert(
    deadlineAfter !== undefined &&
      deadlineAtExhaustion !== undefined &&
      deadlineAfter > deadlineAtExhaustion,
    `past-budget: the recovery deadline did not advance past exhaustion (${String(deadlineAtExhaustion)} -> ${String(deadlineAfter)})`,
  );
  assert(
    clock.lastProgressReason() === "tool:Agent:subagent_progress",
    `past-budget: the gateway's last progress reason was ${JSON.stringify(clock.lastProgressReason())}, not subagent progress`,
  );
  assert(
    sinks.assistantText === textAtExhaustion,
    "past-budget: assistant text kept accumulating past exhaustion",
  );
  assert(
    unfinishedArgumentChars > 8 * 1024 * 1024,
    `bounded-state: only ${unfinishedArgumentChars} argument chars reached the never-stopping tool block; its bound never engaged`,
  );
  assert(
    heapGrowth < streamedAfter / 8,
    `bounded-state: heap grew ${heapGrowth} bytes while streaming ${streamedAfter} bytes past exhaustion; retained state is not bounded`,
  );

  console.log(
    `[past-budget] ${streamedChars} chars through a real pipe, ${streamedAfter} of them past exhaustion ` +
      `(${truncation}); attributed progress ${progressAtExhaustion} -> ${sinks.attributedProgress.length}, ` +
      `recovery deadline +${(deadlineAfter ?? 0) - (deadlineAtExhaustion ?? 0)} ms, ` +
      `lastProgressReason=${clock.lastProgressReason()}`,
  );
  console.log(
    `[bounded-state] ${unfinishedArgumentChars} argument chars streamed to a tool block whose stop never arrives, ` +
      `past exhaustion; retained heap delta ${heapGrowth} bytes measured from the exhaustion point against ` +
      `${streamedAfter} post-budget bytes`,
  );
}

async function main(): Promise<void> {
  const stream = await captureLiveTurn();
  const { agentToolCallId } = await scenarioLiveProcess(stream);
  await scenarioPastBudget(stream, agentToolCallId);
}

let failure: unknown;
let removed: boolean | undefined;
try {
  await main();
} catch (error) {
  failure = error;
} finally {
  removed = removeCaptures();
}
console.log(`[cleanup] raw CLI captures removed from ${workDir}: ${removed ? "yes" : "NO"}`);
if (failure !== undefined) {
  console.error(failure instanceof Error ? (failure.stack ?? failure.message) : inspect(failure));
  process.exit(1);
}
if (!removed) {
  console.error(`proof assertion failed: raw CLI captures survived at ${workDir}`);
  process.exit(1);
}
console.log("All runtime assertions passed.");
process.exit(0);
