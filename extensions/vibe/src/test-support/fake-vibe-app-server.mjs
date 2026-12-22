#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const log = (entry) =>
  process.env.VIBE_FAKE_LOG &&
  appendFileSync(process.env.VIBE_FAKE_LOG, `${JSON.stringify(entry)}\n`);
const channels = new Map();
let sessions = 0;
let turns = 0;
const leftFile = process.env.VIBE_FAKE_LOG && `${process.env.VIBE_FAKE_LOG}.left`;
const conflicted = new Set();
const resumeFaults = new Map();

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

function send(state, message) {
  const line = `${JSON.stringify({ channelId: state.channelId, message })}\n`;
  if (state.batch) {
    state.batch.push(line);
  } else {
    process.stdout.write(line);
  }
}

function flushBatch(state) {
  process.stdout.write(state.batch.join(""));
  state.batch = undefined;
}

function notify(state, method, params) {
  const eventId = ++state.events;
  const frame = { jsonrpc: "2.0", method, params: { eventId, ...params } };
  state.retained.push(
    structuredClone({ eventId, sessionId: params.sessionId, method, params: frame.params }),
  );
  if (method === "history/entryUpdated" && params.patch[0].op === "append") {
    if (state.fault && state.fault !== "duplicate") {
      return;
    }
    if (state.fault === "duplicate") {
      send(state, frame);
    }
  }
  send(state, frame);
}

function call(state, method, params) {
  const id = state.nextRequest++;
  send(state, { jsonrpc: "2.0", id, method, params });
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
  notify(state, "turn/started", { sessionId, turn });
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
    notify(state, "turn/completed", {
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
  if (text.includes("think-first")) {
    const entryId = "thought";
    notify(state, "history/entryAdded", {
      sessionId,
      entry: historyEntry(sessionId, turnId, entryId, { type: "reasoning", text: "Check" }),
    });
    for (const patch of [
      { op: "append", path: "/text", value: " sources" },
      { op: "replace", path: "/generationStatus", value: "completed" },
    ]) {
      notify(state, "history/entryUpdated", { sessionId, turnId, entryId, patch: [patch] });
    }
  }
  if (text.includes("read-retry")) {
    for (const status of ["failed", "completed"]) {
      notify(state, "history/entryAdded", {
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
    notify(state, "history/entryAdded", {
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
    notify(state, "history/entryUpdated", {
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
  if (text.includes("freeze-process")) {
    frozen = true;
    return;
  }
  if (text.includes("hang")) {
    state.hung = true;
    state.ignoreClose = text.includes("hang-stop");
    state.ignoreStop = state.ignoreClose || text.includes("hang-parked");
    const fault = text.match(/hang-parked-(foreign|running)/)?.[1];
    if (fault) {
      resumeFaults.set(sessionId, fault);
    }
    return;
  }
  if (text.includes("call-tool")) {
    const result = await call(state, "tools/call", {
      callId: "client_tool:1",
      name: text.includes("call-tool-yield")
        ? "openclaw.sessions_yield"
        : text.includes("call-tool-mcp")
          ? "openclaw.mail__search_email"
          : "openclaw.lookup",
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
  if (!state.turn || state.turn.cancelled) {
    return;
  }
  const messageId = `assistant-${turnId}`;
  notify(state, "history/entryAdded", {
    sessionId,
    entry: historyEntry(sessionId, turnId, messageId, {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "" }],
    }),
  });
  for (const piece of [reply.slice(0, 5), reply.slice(5)]) {
    notify(state, "history/entryUpdated", {
      sessionId,
      turnId,
      entryId: messageId,
      patch: [{ op: "append", path: "/content/0/text", value: piece }],
    });
  }
  notify(state, "history/entryUpdated", {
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
      notify(state, "session/statsUpdated", {
        sessionId,
        turnId,
        contextWindow: 128000,
        stats: usage,
      });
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
  notify(state, "turn/completed", { sessionId, turn: { ...turn, status: "completed" } });
}

async function handle(state, message) {
  const { id, method, params = {} } = message;
  log({ method, params, pid: process.pid });
  const reply = (result) => send(state, { jsonrpc: "2.0", id, result });
  const fail = (code, text) => send(state, { jsonrpc: "2.0", id, error: { code, message: text } });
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
        runtime: {
          config: { activeModel: { alias: params.modelAlias, thinking: params.reasoningEffort } },
        },
      });
    case "initialize":
      return reply({
        serverInfo: { name: "vibe", version: "0.0.0-test" },
        cliAuthMechanism: process.env.MISTRAL_API_KEY ? "api_key" : "oidc",
        protocolVersion: Number(process.env.VIBE_FAKE_PROTOCOL ?? 1),
      });
    case "initialized":
      return;
    case "session/sideQuestion":
      notify(state, "session/sideQuestion/delta", {
        sessionId: params.sessionId,
        requestId: params.requestId,
        text: "Second",
      });
      return reply({ answer: "Second item" });
    case "session/start":
      return reply({
        state: { eventId: state.events, session: { id: `vibe-session-${++sessions}` } },
      });
    case "events/read": {
      if (state.fault === "expired") {
        return fail("stale_cursor", "event_gap");
      }
      const missed = state.retained.filter((event) => event.eventId > params.afterEventId);
      if (state.fault === "foreign") {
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
      if (resumeFaults.has(params.sessionId)) {
        const foreign = resumeFaults.get(params.sessionId) === "foreign";
        const session = {
          id: foreign ? "another-session" : params.sessionId,
          status: { type: foreign ? "idle" : "running" },
        };
        return reply({ state: { eventId: state.events, session } });
      }
      if (leftTurns().has(params.sessionId)) {
        if (params.interruptLeftTurn) {
          markLeft(params.sessionId, false);
        } else {
          conflicted.add(params.sessionId);
        }
      }
      return reply({
        state: {
          eventId: state.events,
          session: { id: params.sessionId, status: { type: "idle" } },
        },
      });
    case "turn/start": {
      if (conflicted.has(params.sessionId)) {
        return fail("conflict", "A turn is already running");
      }
      const turnId = `turn-${++turns}`;
      const text = params.message.map((part) => part.text).join("");
      state.fault = text.match(/fault-(lost|expired|duplicate|foreign)/)?.[1];
      state.batch = text.includes("instant") ? [] : undefined;
      reply({ turn: { id: turnId, status: "in_progress" } });
      void runTurn(state, params.sessionId, turnId, text);
      if (state.batch) {
        flushBatch(state);
      }
      return;
    }
    case "turn/steer":
      state.turn?.steers.push(params.message.map((part) => part.text).join(""));
      state.batch = [];
      reply({ accepted: true });
      if (state.turn.steers.length >= (state.requiredSteers ?? 1)) {
        state.release?.();
      }
      await Promise.resolve();
      flushBatch(state);
      return;
    case "session/stop": {
      if (state.ignoreStop) {
        return;
      }
      markLeft(params.sessionId, false);
      reply({});
      send(state, null);
      channels.delete(state.channelId);
      return;
    }
    case "turn/interrupt":
      if (state.hung) {
        return;
      }
      reply({});
      if (state.turn) {
        state.turn.cancelled = true;
        markLeft(params.sessionId, false);
        notify(state, "turn/completed", {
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
  const { channelId, message } = JSON.parse(line);
  if (!process.argv.includes("--multiplex") || typeof channelId !== "string") {
    throw new Error("missing multiplex frame");
  }
  const connection = channels.get(channelId) ?? {
    channelId,
    nextRequest: 1000,
    pending: new Map(),
    events: 0,
    retained: [],
  };
  if (message === null) {
    if (connection.ignoreClose) {
      return;
    }
    channels.delete(channelId);
    send(connection, null);
    return;
  }
  channels.set(channelId, connection);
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
