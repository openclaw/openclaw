#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const log = (entry) =>
  process.env.VIBE_FAKE_LOG &&
  appendFileSync(process.env.VIBE_FAKE_LOG, `${JSON.stringify(entry)}\n`);
const connection = { nextRequest: 1000, pending: new Map() };
let sessions = 0;
let events = 0;
let turns = 0;
const retained = [];
let fault;
let batch;
const leftFile = process.env.VIBE_FAKE_LOG && `${process.env.VIBE_FAKE_LOG}.left`;
const conflicted = new Set();

function leftTurns() {
  try {
    return new Set(readFileSync(leftFile, "utf8").split("\n").filter(Boolean));
  } catch {
    return new Set();
  }
}

function markLeft(sessionId, running) {
  if (!leftFile) {
    return;
  }
  const left = leftTurns();
  if (running) {
    left.add(sessionId);
  } else {
    left.delete(sessionId);
  }
  writeFileSync(leftFile, [...left].join("\n"));
}
let frozen = false;

function send(message) {
  const line = `${JSON.stringify(message)}\n`;
  if (batch) {
    batch.push(line);
  } else {
    process.stdout.write(line);
  }
}

function notify(method, params) {
  const eventId = ++events;
  const frame = { jsonrpc: "2.0", method, params: { eventId, ...params } };
  retained.push(
    structuredClone({ eventId, sessionId: params.sessionId, method, params: frame.params }),
  );
  if (method === "history/entryUpdated" && params.patch[0].op === "append") {
    if (fault && fault !== "duplicate") {
      return;
    }
    if (fault === "duplicate") {
      send(frame);
    }
  }
  send(frame);
}

function call(state, method, params) {
  const id = state.nextRequest++;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => {
    state.pending.set(id, resolve);
  });
}

function historyEntry(sessionId, turnId, id, fields) {
  return { id, sessionId, turnId, generationStatus: "in_progress", ...fields };
}

async function runTurn(state, sessionId, turnId, text) {
  const turn = { id: turnId, sessionId, status: "in_progress" };
  state.turn = { turn, steers: [] };
  markLeft(sessionId, true);
  notify("turn/started", { sessionId, turn });
  if (text.includes("crash-with-child")) {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], {
      stdio: "ignore",
    });
    log({ method: "child", params: { pid: child.pid } });
    process.exit(1);
  }
  if (text.includes("invalid-key")) {
    markLeft(sessionId, false);
    state.turn = undefined;
    notify("turn/completed", {
      sessionId,
      turn: {
        ...turn,
        status: "failed",
        error: { code: "invalid_api_key", message: "Unauthorized" },
      },
    });
    return;
  }
  let reply = `echo: ${text.split("\n").at(-1)}`;
  if (text.includes("read-retry")) {
    for (const status of ["failed", "completed"]) {
      notify("history/entryAdded", {
        sessionId,
        entry: historyEntry(sessionId, turnId, `read-${status}`, {
          type: "effect",
          detail: { toolName: "file_system.read_file" },
          state: { status },
        }),
      });
    }
  }
  if (/mid-sentence|stop-partial|two-corrections|stop-with-steer/u.test(text)) {
    state.requiredSteers = text.includes("two-corrections")
      ? 2
      : text.includes("stop-with-steer")
        ? Infinity
        : 1;
    const entryId = `prefix-${turnId}`;
    notify("history/entryAdded", {
      sessionId,
      entry: historyEntry(sessionId, turnId, entryId, {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Before" }],
      }),
    });
    await new Promise((resolve) => {
      state.release = resolve;
    });
    if (state.turn.cancelled) {
      return;
    }
    notify("history/entryUpdated", {
      sessionId,
      turnId,
      entryId,
      patch: [
        { op: "append", path: "/content/0/text", value: " correction." },
        { op: "replace", path: "/generationStatus", value: "completed" },
      ],
    });
    reply = "After correction.";
  }
  if (text.includes("delayed")) {
    await delay(1200);
  }
  if (text.includes("hang")) {
    frozen = true;
    return;
  }
  if (text.includes("call-tool")) {
    const result = await call(state, "tools/call", {
      callId: "client_tool:1",
      name: "openclaw.lookup",
      input: { query: "penguins" },
      toolCallId: "typescript:1",
      caller: { sessionId, rootSessionId: sessionId },
    });
    reply = `tool said ${result.output ?? `error ${result.error?.message}`}`;
  }
  if (text.includes("needs-approval")) {
    const callbackId = `approval-${turnId}`;
    const answered = new Promise((resolve) => {
      state.approval = { callbackId, resolve };
    });
    const ack = await call(state, "callback/call", {
      callback: {
        id: callbackId,
        callbackId,
        sessionId,
        turnId,
        type: "callback",
        relatedEntryId: "effect-1",
        detail: {
          kind: "approval",
          choices: ["approve", "approve_for_session", "deny", "cancel_turn"],
          effect: {
            toolName: "file_system.bash",
            display: { summary: "bash: rm -rf build" },
            input: { command: "rm -rf build" },
          },
        },
      },
    });
    const answer = await answered;
    reply = `approval ${ack.accepted ? answer.decision.type : "rejected"}`;
  }
  if (text.includes("slow")) {
    await new Promise((resolve) => {
      state.release = resolve;
    });
    reply += state.turn.steers.map((steer) => ` +${steer}`).join("");
  }
  if (state.turn.cancelled) {
    return;
  }
  const messageId = `assistant-${turnId}`;
  notify("history/entryAdded", {
    sessionId,
    entry: historyEntry(sessionId, turnId, messageId, {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "" }],
    }),
  });
  for (const piece of [reply.slice(0, 5), reply.slice(5)]) {
    notify("history/entryUpdated", {
      sessionId,
      turnId,
      entryId: messageId,
      patch: [{ op: "append", path: "/content/0/text", value: piece }],
    });
  }
  notify("history/entryUpdated", {
    sessionId,
    turnId,
    entryId: messageId,
    patch: [{ op: "replace", path: "/generationStatus", value: "completed" }],
  });
  if (text.includes("usage-check")) {
    const usage = (state.usage ??= {
      sessionPromptTokens: 0,
      sessionCompletionTokens: 0,
      sessionCachedTokens: 0,
    });
    const report = () =>
      notify("session/statsUpdated", { sessionId, turnId, contextWindow: 128000, stats: usage });
    report();
    for (const [prompt, completion, cached] of [
      [100, 12, 30],
      [160, 8, 90],
    ]) {
      usage.sessionPromptTokens += prompt;
      usage.sessionCompletionTokens += completion;
      usage.sessionCachedTokens += cached;
      usage.contextTokens = prompt + completion;
      usage.lastTurnPromptTokens = prompt;
      report();
      report();
    }
  }
  state.turn = undefined;
  markLeft(sessionId, false);
  notify("turn/completed", { sessionId, turn: { ...turn, status: "completed" } });
}

async function handle(state, message) {
  const { id, method, params = {} } = message;
  log({ method, params });
  const reply = (result) => send({ jsonrpc: "2.0", id, result });
  const fail = (code, text) => send({ jsonrpc: "2.0", id, error: { code, message: text } });
  if (process.env.VIBE_FAKE_FREEZE === method) {
    frozen = true;
    log({ method: "frozen" });
    return;
  }
  switch (method) {
    case "config/read":
      return reply({
        config: {
          models: [
            { alias: "mistral-large-4-0", source: "catalog", requires: { kind: "higher_plan" } },
            {
              alias: "mistral-5-0-nano",
              source: "catalog",
              requires: null,
              missingApiKey: null,
              thinking: "high",
              thinkingLevels: ["low", "high", "max"],
            },
            { alias: "mistral-local", source: "local" },
          ],
          activeModel: {
            alias: "mistral-large-4-0",
            thinking: "medium",
            thinkingLevels: ["low", "medium", "high"],
          },
        },
      });
    case "config/model/write":
      return reply({
        rejected: false,
        runtime: { config: { activeModel: { thinking: params.reasoningEffort } } },
      });
    case "initialize":
      return reply({
        serverInfo: { name: "vibe", version: "0.0.0-test" },
        cliAuthMechanism: process.env.MISTRAL_API_KEY ? "api_key" : "oidc",
        protocolVersion: Number(process.env.VIBE_FAKE_PROTOCOL ?? 1),
      });
    case "initialized":
      return;
    case "session/start":
      return reply({ state: { eventId: events, session: { id: `vibe-session-${++sessions}` } } });
    case "events/read": {
      if (fault === "expired") {
        return fail("stale_cursor", "event_gap");
      }
      const missed = retained.filter((event) => event.eventId > params.afterEventId);
      if (fault === "foreign") {
        missed[0].params.sessionId = "different-session";
      }
      return reply({ type: "events", events: missed.slice(0, 1), hasMore: missed.length > 1 });
    }
    case "session/compact":
      return reply({ state: { session: { id: params.sessionId } }, summary: "Saved context" });
    case "session/resume":
      if (!String(params.sessionId).startsWith("vibe-session-")) {
        return fail("not_found", "Session not found");
      }
      if (leftTurns().has(params.sessionId)) {
        if (params.interruptLeftTurn) {
          markLeft(params.sessionId, false);
        } else {
          conflicted.add(params.sessionId);
        }
      }
      return reply({ state: { eventId: events, session: { id: params.sessionId } } });
    case "turn/start": {
      if (conflicted.has(params.sessionId)) {
        return fail("conflict", "A turn is already running");
      }
      const turnId = `turn-${++turns}`;
      const text = params.message.map((part) => part.text).join("");
      fault = text.match(/fault-(lost|expired|duplicate|foreign)/)?.[1];
      batch = text.includes("instant") ? [] : undefined;
      reply({ turn: { id: turnId, status: "in_progress" } });
      void runTurn(state, params.sessionId, turnId, text);
      if (batch) {
        process.stdout.write(batch.join(""));
        batch = undefined;
      }
      return;
    }
    case "turn/steer":
      state.turn?.steers.push(params.message.map((part) => part.text).join(""));
      reply({ accepted: true });
      if (state.turn.steers.length >= (state.requiredSteers ?? 1)) {
        state.release?.();
      }
      return;
    case "turn/interrupt":
      reply({});
      if (state.turn) {
        state.turn.cancelled = true;
        markLeft(params.sessionId, false);
        notify("turn/completed", {
          sessionId: params.sessionId,
          turn: { ...state.turn.turn, status: "cancelled" },
        });
        state.turn = undefined;
        state.release?.();
      }
      return;
    case "callback/result":
      reply({ accepted: true });
      state.approval?.resolve(params.result.output);
      return;
    default:
      return fail("method_not_found", method);
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (frozen) {
    return;
  }
  const message = JSON.parse(line);
  if (message.method === undefined && message.id !== undefined) {
    const resolve = connection.pending.get(message.id);
    connection.pending.delete(message.id);
    resolve?.(message.result ?? { error: message.error });
    return;
  }
  void handle(connection, message);
});
process.stdin.on("end", () => {
  log({ method: "process/end" });
  process.exit(0);
});
