#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { EXPECTED_SCHEMA_FINGERPRINT } from "@muse-code/sdk";

function log(value) {
  if (process.env.MUSE_REQUEST_LOG) {
    const line = typeof value === "string" ? value : JSON.stringify(value);
    appendFileSync(process.env.MUSE_REQUEST_LOG, `${line}\n`);
  }
}
log({
  event: "spawn",
  pid: process.pid,
  args: process.argv.slice(2),
  noAutoUpdate: process.env.MUSE_NO_AUTO_UPDATE,
  credentialBackend: process.env.TBH_CREDENTIAL_BACKEND,
  configHome: process.env.XDG_CONFIG_HOME,
  path: process.env.PATH,
});

let cursor = 0;
let active;
const sessions = new Map();
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const reply = (id, result) => send({ id, result });
const reject = (id, code, message, kind) => send({ id, error: { code, message, data: { kind } } });
function gated(env, id, result) {
  if (!process.env[env]) {
    reply(id, result);
    return;
  }
  const gate = createConnection(process.env[env]);
  gate.on("connect", () => gate.write(String(process.pid)));
  gate.once("data", () => {
    reply(id, result);
    gate.end();
  });
}
const accept = (id, params, extra = {}) =>
  reply(id, { commandId: params.commandId, status: "accepted", ...extra });
const event = (method, params) =>
  send({ method, params: { ...active, ...params, viewCursor: String(++cursor) } });
const sourceRange = { start: 0, end: 1 };
function item(kind, status, extra = {}) {
  const itemId = typeof extra.itemId === "string" ? extra.itemId : `${active.turnId}-${kind}`;
  const starting = status === "inProgress";
  event(starting ? "item/started" : "item/completed", {
    item: { itemId, turnId: active.turnId, kind, revision: starting ? 1 : 2, status, ...extra },
    ...(starting ? {} : { sourceRange }),
  });
  return itemId;
}
function complete(terminal, error) {
  log({ event: "terminal", terminal });
  event("turn/completed", { terminal, sourceRange, ...(error ? { error } : {}) });
}
const fail = (kind, message) => complete("failed", { kind, message, retryable: false });
const choice = (choiceId, decision, label) => ({ choiceId, decision, scope: "once", label });
function answer() {
  const itemId = item("reasoning", "inProgress", { text: "" });
  event("item/delta", { itemId, field: "summary.0", delta: "Considering" });
  item("reasoning", "completed", { text: "", summary: ["Considering"] });
  if (active.prompt === "tool" || active.prompt === "tool-failure") {
    item("toolCall", active.prompt === "tool-failure" ? "failed" : "completed", {
      tool: "read_file",
      callId: "call-1",
      args: '{"path":"a.txt"}',
      visibleOutput: "file content",
    });
  }
  if (active.prompt === "commentary-tool") {
    const commentId = item("agentMessage", "inProgress", {
      itemId: `${active.turnId}-commentary`,
      text: "",
    });
    event("item/delta", { itemId: commentId, delta: "Looking up the file." });
    item("agentMessage", "completed", {
      itemId: commentId,
      text: "Looking up the file.",
      messagePhase: "commentary",
    });
    item("toolCall", "completed", {
      tool: "read_file",
      callId: "call-1",
      args: '{"path":"a.txt"}',
      visibleOutput: "file content",
    });
  }
  if (active.prompt === "usage") {
    const notice = (turnId, promptTokens, totalTokens, usage = { reasoningTokens: 5 }) =>
      event("session/tokenUsage", { turnId, promptTokens, totalTokens, usage });
    notice(active.turnId, 1000, 1020);
    notice(active.turnId, 1200, 1234);
    notice("other", 5, 9);
    notice(active.turnId, "1", 9);
  }
  const responses = new Map([
    ["credential", `credential:${process.env.META_API_KEY ?? "cli-login"}`],
    ["effort", `effort:${active.reasoningEffort}`],
  ]);
  const text = responses.get(active.prompt) ?? `${active.resumed ? "resumed" : "started"}: hello`;
  const messageId = item("agentMessage", "inProgress", { text: "" });
  event("item/delta", { itemId: messageId, delta: text.slice(0, 8) });
  event("item/delta", { itemId: messageId, delta: text.slice(8) });
  item("agentMessage", "completed", { text });
  if (active.prompt !== "settle") {
    complete("completed");
  }
}
function requestApproval(toolName, denyOnly = false) {
  const { turnId } = active;
  event("approval/requested", {
    approvalId: `approval-${turnId}`,
    currentRequirementId: { approvalId: `approval-${turnId}`, sourceIndex: 0 },
    availableChoices: [
      ...(denyOnly ? [] : [choice("server-allow-id", "approved", "Allow")]),
      choice(denyOnly ? "server-only" : "server-deny-id", "denied", "Deny"),
    ],
    itemId: `tool-${turnId}`,
    toolCallId: `call-${turnId}`,
    toolName,
    rawArgs: '{"command":"pwd"}',
    subject: { kind: "command", command: "pwd" },
    judgeEscalated: false,
    protectedWrite: false,
    taskId: "task-1",
    sourceRange,
  });
}
let script;
function playScript() {
  let count = 0;
  script = createConnection(process.env.MUSE_FIXTURE_SCRIPT);
  createInterface({ input: script }).on("line", (line) => {
    const { say, tool, approve } = JSON.parse(line);
    const itemId = `${active.turnId}-${++count}`;
    if (say) {
      item("agentMessage", "completed", { itemId, text: say });
    } else if (tool) {
      item("toolCall", "completed", { itemId, tool: "read_file", callId: tool, args: "{}" });
    } else if (approve) {
      requestApproval(approve);
    } else {
      complete("completed");
    }
  });
}
createInterface({ input: process.stdin }).on("line", (line) => {
  log(line);
  const { id, method, params = {} } = JSON.parse(line);
  if (method === "initialize") {
    const result = {
      serverInfo: { name: "fake_muse", version: "1" },
      schema: { fingerprint: EXPECTED_SCHEMA_FINGERPRINT, version: 1 },
      grantedCapabilities: [],
      experimentalApi: false,
      platformOs: "linux",
    };
    gated("MUSE_FIXTURE_INITIALIZE_GATE", id, result);
  } else if (method === "model/list") {
    const result = process.env.MUSE_FIXTURE_CATALOG_PATH
      ? JSON.parse(readFileSync(process.env.MUSE_FIXTURE_CATALOG_PATH, "utf8"))
      : {
          providerId: "meta",
          profileId: "fixture",
          source: process.env.MUSE_FIXTURE_CATALOG_SOURCE ?? "providerCatalog",
          models: [{ providerId: "meta", modelId: "muse-spark-1.3" }],
        };
    gated("MUSE_FIXTURE_CATALOG_GATE", id, result);
  } else if (method === "session/start" || method === "session/resume") {
    const resumed = method === "session/resume";
    const refusal = new Map([
      ["missing-session", [-32020, "session not found", "sessionNotFound"]],
      ["refused-session", [-32603, "retained session refused (class c)", "internal"]],
      ["busy-session", [-32021, "session in use", "sessionInUse"]],
    ]).get(params.sessionId);
    if (resumed && refusal) {
      reject(id, ...refusal);
      return;
    }
    const sessionId = resumed ? params.sessionId : randomUUID();
    sessions.set(sessionId, resumed);
    reply(id, {
      session: { sessionId },
      ...(resumed ? { history: { mode: "none" } } : {}),
      viewCursor: String(cursor),
    });
  } else if (method === "turn/start") {
    active = {
      sessionId: params.sessionId,
      turnId: params.commandId,
      prompt:
        /\bfixture:([a-z]+)\b/u.exec(params.input[0].text)?.[1] ?? params.input[0].text.trim(),
      resumed: sessions.get(params.sessionId),
      reasoningEffort: params.reasoningEffort,
    };
    accept(id, params, { disposition: "started", startedNewTurn: true, turnId: active.turnId });
    setImmediate(() => {
      const { prompt } = active;
      event("turn/started", { commandId: params.commandId, sourceRange });
      if (process.env.MUSE_FIXTURE_SCRIPT) {
        playScript();
      } else if (prompt === "crash") {
        process.stderr.write("fixture: provider process crashed\n");
        process.exit(7);
      } else if (prompt === "fail") {
        fail("providerError", "fixture provider rejected authentication");
      } else if (prompt === "loggedout") {
        fail("authRequired", "not logged in: run /login to add an API key");
      } else if (prompt === "quota" || prompt === "quota-invalid") {
        complete("failed", {
          kind: "modelError",
          message: "fixture quota exhausted",
          retryable: false,
          quota: {
            limitKind: "tierLimit",
            resetsAtMs: prompt === "quota" ? Date.UTC(2030, 0, 2, 3, 4) : 8_640_000_000_000_001,
          },
        });
      } else if (["approval", "approval-settle", "approval-deny-only"].includes(prompt)) {
        const denyOnly = prompt === "approval-deny-only";
        // Tool name sized so the 80-UTF-16-unit title bound lands inside an astral pair.
        const toolName = prompt === "approval-settle" ? `shell${"😀".repeat(40)}` : "shell";
        requestApproval(toolName, denyOnly);
      } else if (prompt !== "wait" && prompt !== "stuck") {
        answer();
      }
    });
  } else if (method === "approval/decide") {
    accept(id, params, { approvalId: params.approvalId });
    if (params.choiceId !== "server-allow-id") {
      fail("approvalDenied", "denied");
    } else {
      setImmediate(answer);
    }
  } else if (method === "turn/interrupt") {
    if (active.prompt === "stuck") {
      // Acknowledge cancellation but never settle, exercising the harness deadline.
      gated("MUSE_FIXTURE_INTERRUPT_GATE", id, { commandId: params.commandId, status: "accepted" });
      return;
    }
    accept(id, params);
    if (active.prompt === "settle" || active.prompt === "approval-settle") {
      setTimeout(() => complete("cancelled"), 80);
    } else {
      complete("cancelled");
      script?.write("cancelled\n");
    }
  } else if (method !== "initialized") {
    send({ id, error: { code: -32601, message: `Unsupported fixture method ${method}` } });
  }
});
