import fs from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createCliJsonlStreamingParser } from "../src/agents/cli-output-stream.js";

const [
  capturePath,
  revision = "candidate",
  sampleValue = "1",
  warmupsValue = "100",
  iterationsValue = "1000",
] = process.argv.slice(2);
if (!capturePath || process.argv.length > 7) {
  throw new Error(
    "Usage: node --import ./scripts/tsx.mjs scripts/bench-claude-native-replay.mts <capture.json> [revision] [sample] [warmups] [iterations]",
  );
}
function integer(value: string, minimum: number) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum) {
    throw new Error(`Expected an integer >= ${minimum}, got ${value}`);
  }
  return number;
}
const sample = integer(sampleValue, 1);
const warmups = integer(warmupsValue, 0);
const iterations = integer(iterationsValue, 1);
const capture: unknown = JSON.parse(fs.readFileSync(capturePath, "utf8"));
if (!isRecord(capture) || !Array.isArray(capture.nativeClaudeEvents)) {
  throw new Error("Expected a sanitized capture with nativeClaudeEvents");
}
const native = capture.nativeClaudeEvents.map((event: unknown) => {
  if (
    !isRecord(event) ||
    (event.role !== "assistant" && event.role !== "user") ||
    typeof event.uuid !== "string" ||
    typeof event.timestamp !== "string" ||
    !Number.isFinite(Date.parse(event.timestamp)) ||
    !Array.isArray(event.content)
  ) {
    throw new Error("Each captured event needs a role, uuid, timestamp, and content array");
  }
  const content: unknown[] = event.content;
  return { role: event.role, uuid: event.uuid, timestamp: event.timestamp, content };
});
const last = native.findLast((event) => event.role === "assistant");
if (!last) {
  throw new Error("Capture has no assistant event");
}
const finalText = last.content
  .filter((block: unknown) => isRecord(block) && block.type === "text")
  .map((block: unknown) => {
    if (!isRecord(block) || typeof block.text !== "string") {
      throw new Error("Captured text blocks must contain text");
    }
    return block.text;
  })
  .join("\n");
const frames = [
  { type: "system", subtype: "init", session_id: "capture-replay" },
  ...native.map((event) => ({
    type: event.role,
    uuid: event.uuid,
    timestamp: event.timestamp,
    session_id: "capture-replay",
    message: { role: event.role, content: event.content },
  })),
  { type: "result", subtype: "success", session_id: "capture-replay", result: finalText },
].map((frame) => JSON.stringify(frame) + "\n");
let callbacks: Record<string, number> = {};
let parses = 0;
let nativeEvents = {
  initial: 0,
  metadataUpdate: 0,
  commentaryTrue: 0,
  commentaryFalse: 0,
  repeatedUnchanged: 0,
};
const parse = JSON.parse;
const cb = (name: string) => () => {
  callbacks[name] = (callbacks[name] ?? 0) + 1;
};
function replay() {
  const seenNative = new Map<string, boolean | undefined>();
  const parser = createCliJsonlStreamingParser({
    backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
    providerId: "claude-cli",
    onAssistantDelta: cb("assistant"),
    onCommentaryText: cb("commentary"),
    onNativeReply: (reply) => {
      callbacks.nativeReply = (callbacks.nativeReply ?? 0) + 1;
      const key = reply.cliSessionId + ":" + reply.externalId;
      if (!seenNative.has(key)) {
        nativeEvents.initial++;
      } else if (seenNative.get(key) !== reply.commentary) {
        nativeEvents.metadataUpdate++;
        if (reply.commentary === true) {
          nativeEvents.commentaryTrue++;
        }
        if (reply.commentary === false) {
          nativeEvents.commentaryFalse++;
        }
      } else {
        nativeEvents.repeatedUnchanged++;
      }
      seenNative.set(key, reply.commentary);
    },
    onNativeReplyRejected: cb("rejected"),
    onNativeReplyStreamed: cb("streamed"),
    onCompletedReply: cb("completed"),
    onToolUseStart: cb("toolStart"),
    onToolInputDelta: cb("toolInput"),
    onToolResult: cb("toolResult"),
    onThinkingDelta: cb("thinking"),
    onSessionId: cb("session"),
    onUsage: cb("usage"),
    onAssistantMessage: cb("assistantMessage"),
    onJsonlLine: cb("jsonlLine"),
  });
  for (const frame of frames) {
    parser.push(frame);
  }
  parser.finish();
  const output = parser.getOutput();
  if (output?.errorText || !output?.text) {
    throw new Error("Captured parser replay did not produce ordinary output");
  }
}
for (let i = 0; i < warmups; i++) {
  replay();
}
callbacks = {};
nativeEvents = {
  initial: 0,
  metadataUpdate: 0,
  commentaryTrue: 0,
  commentaryFalse: 0,
  repeatedUnchanged: 0,
};
JSON.parse = (...args: Parameters<typeof JSON.parse>) => {
  parses++;
  return Reflect.apply(parse, JSON, args);
};
const start = performance.now();
for (let i = 0; i < iterations; i++) {
  replay();
}
const elapsed = performance.now() - start;
JSON.parse = parse;
console.log(
  JSON.stringify({
    revision,
    sample,
    warmups,
    iterations,
    millisecondsPerReplay: elapsed / iterations,
    callbacksPerReplay: Object.fromEntries(
      Object.entries(callbacks).map(([key, value]) => [key, value / iterations]),
    ),
    nativeReplyEventsPerReplay: Object.fromEntries(
      Object.entries(nativeEvents).map(([key, value]) => [key, value / iterations]),
    ),
    operationsPerReplay: {
      parserCreate: 1,
      push: frames.length,
      finish: 1,
      getOutput: 1,
      jsonParse: parses / iterations,
    },
    input: {
      capturedEvents: native.length,
      reconstructedFrames: frames.length,
      bytes: frames.reduce((sum, frame) => sum + Buffer.byteLength(frame), 0),
    },
    loadAverage: os.loadavg(),
  }),
);
