#!/usr/bin/env node
// Minimal multiplexed vibe-app-server for harness tests. Logs every request to VIBE_FAKE_LOG.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (entry) =>
  process.env.VIBE_FAKE_LOG &&
  appendFileSync(process.env.VIBE_FAKE_LOG, `${JSON.stringify(entry)}\n`);
const channels = new Map();
let sessions = 0;
let events = 0;

function send(channelId, message) {
  process.stdout.write(`${JSON.stringify({ channelId, message })}\n`);
}

function channel(id) {
  let state = channels.get(id);
  if (!state) {
    state = { id, nextRequest: 1000, pending: new Map(), turn: undefined };
    channels.set(id, state);
  }
  return state;
}

function notify(state, method, params) {
  send(state.id, { jsonrpc: "2.0", method, params: { eventId: ++events, ...params } });
}

function call(state, method, params) {
  const id = state.nextRequest++;
  send(state.id, { jsonrpc: "2.0", id, method, params });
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
  notify(state, "turn/started", { sessionId, turn });
  let reply = `echo: ${text.split("\n").at(-1)}`;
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
  state.turn = undefined;
  notify(state, "turn/completed", { sessionId, turn: { ...turn, status: "completed" } });
}

async function handle(state, message) {
  const { id, method, params = {} } = message;
  log({ channel: state.id, method, params });
  const reply = (result) => send(state.id, { jsonrpc: "2.0", id, result });
  const fail = (code, text) =>
    send(state.id, { jsonrpc: "2.0", id, error: { code, message: text } });
  switch (method) {
    case "initialize":
      return reply({
        serverInfo: { name: "vibe", version: "0.0.0-test" },
        protocolVersion: Number(process.env.VIBE_FAKE_PROTOCOL ?? 1),
      });
    case "initialized":
      return;
    case "session/start":
      return reply({ state: { session: { id: `vibe-session-${++sessions}` } } });
    case "session/resume":
      if (!String(params.sessionId).startsWith("vibe-session-")) {
        return fail("not_found", "Session not found");
      }
      return reply({ state: { session: { id: params.sessionId } } });
    case "turn/start": {
      const turnId = `turn-${++events}`;
      reply({ turn: { id: turnId, status: "in_progress" } });
      const text = params.message.map((part) => part.text).join("");
      void runTurn(state, params.sessionId, turnId, text);
      return;
    }
    case "turn/steer":
      state.turn?.steers.push(params.message.map((part) => part.text).join(""));
      reply({ accepted: true });
      state.release?.();
      return;
    case "turn/interrupt":
      reply({});
      if (state.turn) {
        state.turn.cancelled = true;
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
  const frame = JSON.parse(line);
  const state = channel(frame.channelId);
  if (frame.message === null) {
    log({ channel: frame.channelId, method: "channel/close" });
    channels.delete(frame.channelId);
    send(frame.channelId, null);
    return;
  }
  const message = frame.message;
  if (message.method === undefined && message.id !== undefined) {
    const resolve = state.pending.get(message.id);
    state.pending.delete(message.id);
    resolve?.(message.result ?? { error: message.error });
    return;
  }
  void handle(state, message);
});
process.stdin.on("end", () => process.exit(0));
