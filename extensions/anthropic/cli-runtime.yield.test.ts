import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  CliBackendMessageInjection,
  CliBackendTurnInterrupt,
} from "openclaw/plugin-sdk/cli-backend";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, expect, it, vi } from "vitest";
import {
  collectClaudeCli,
  createCliTestHarness,
  resultDetail,
  waitForProcessExit,
  withClaudeCliTestDeadline,
} from "./cli-runtime.test-support.js";
import { executeClaudeCli } from "./cli.runtime.js";

const harness = createCliTestHarness("openclaw-claude-yield-");
afterEach(() => harness.cleanup());

const fixture = String.raw`
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, watch, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const nativeSessionId = process.env.NATIVE_SESSION_ID ?? "fixture-session";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    send({ type: "control_response", response: {
      subtype: "success", request_id: message.request_id, response: {},
    } });
    if (message.request.subtype === "interrupt") {
      appendFileSync("native-history.txt", "[Request interrupted by user]\n");
      send({ type: "result", subtype: "error_during_execution", is_error: true,
        terminal_reason: "aborted_tools", session_id: nativeSessionId });
    }
  } else {
    assert.equal(message.type, "user");
    if (process.argv.includes("--resume") && !process.argv.includes("--fork-session")) {
      send({ type: "result", subtype: "success", is_error: false,
        session_id: nativeSessionId, result: JSON.stringify({
          pid: process.pid, resumed: true, history: readFileSync("native-history.txt", "utf8"),
        }) });
    } else {
      writeFileSync("native-history.txt", "accepted tool result\n");
      send({ type: "system", subtype: "init", session_id: nativeSessionId });
      if (process.env.LATE_REPLY === "yes") {
        writeFileSync("release", "");
        const watcher = watch("release", () => {
          watcher.close();
          send({ type: "assistant", message: { id: "late", stop_reason: null, usage: { input_tokens: 9, output_tokens: 58 },
            content: [{ type: "text", text: "duplicate conclusion" }] } });
          send({ type: "result", result: "duplicate conclusion", usage: { output_tokens: 310 } });
        });
      }
      send({ type: "system", subtype: "fixture_ready", pid: process.pid });
    }
  }
}
`;

it.each([
  { name: "fresh", inputId: "fixture-session", nativeId: "fixture-session", fork: false },
  { name: "forked", inputId: "parent-session", nativeId: "fork-session", fork: true },
  {
    name: "final reply",
    inputId: "fixture-session",
    nativeId: "fixture-session",
    fork: false,
    reply: true,
  },
])(
  "ends a $name turn and resumes its native history",
  async ({ inputId, nativeId, fork, reply }) => {
    let interrupt: CliBackendTurnInterrupt | undefined;
    const context = await harness.context(
      fixture,
      {
        sessionId: inputId,
        useResume: fork,
        liveSession: harness.liveSession(),
        registerTurnInterrupt: (value) => {
          interrupt = value;
        },
      },
      { NATIVE_SESSION_ID: nativeId, LATE_REPLY: reply ? "yes" : "no" },
    );
    if (fork) {
      context.args = [...context.args, "--fork-session"];
    }
    const records: Record<string, unknown>[] = [];
    for await (const record of executeClaudeCli(withClaudeCliTestDeadline(context))) {
      records.push(record);
      if (record.subtype === "fixture_ready") {
        expect(interrupt).toBeDefined();
        const ending = interrupt!.interrupt(reply ? "source_reply" : "yield");
        if (reply) {
          await writeFile(path.join(context.cwd, "release"), "finish call");
        }
        await ending;
      }
    }
    expect(records.filter((record) => record.type === "result")).toEqual([
      expect.objectContaining({ subtype: "success", is_error: false, result: "" }),
    ]);
    if (reply) {
      expect(records.find((record) => record.type === "result")?.usage).toEqual({
        output_tokens: 310,
      });
      expect(records.find((record) => record.type === "assistant")?.message).toMatchObject({
        id: "late",
        stop_reason: null,
        usage: { input_tokens: 9, output_tokens: 58 },
      });
      expect(JSON.stringify(records)).not.toContain("duplicate conclusion");
    }
    expect(context.liveSession!.current()).toBeUndefined();
    const sessionIds = records.flatMap(({ session_id }) =>
      typeof session_id === "string" ? [session_id] : [],
    );
    expect(new Set(sessionIds)).toEqual(new Set([nativeId]));
    const nativePid = records.find((record) => record.subtype === "fixture_ready")?.pid;
    assert(typeof nativePid === "number");
    await waitForProcessExit([nativePid], AbortSignal.timeout(10_000));
    const resumed = resultDetail(
      await collectClaudeCli({
        ...context,
        sessionId: nativeId,
        args: context.args.filter((arg) => arg !== "--fork-session"),
        useResume: true,
      }),
    );
    expect(resumed.resumed).toBe(true);
    expect(resumed.pid).not.toBe(nativePid);
    expect(resumed.history).toBe("accepted tool result\n");
  },
);

it.each([
  { ending: true, background: false, notification: false, cancel: false },
  { ending: true, background: true, notification: false, cancel: false },
  { ending: false, background: false, notification: false, cancel: false },
  { ending: true, background: false, notification: true, cancel: false },
  { ending: true, background: false, notification: false, cancel: true },
])(
  "stops only a confirmed yield before the next request ($ending, background=$background, notification=$notification, cancel=$cancel)",
  async ({ ending, background, notification, cancel }) => {
    const completeYieldTurn = vi.fn(() => ending);
    const context = await harness.context(
      String.raw`
import { createInterface } from "node:readline";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
let hooks;
let inputs = 0;
let inputUuid;
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  const toolName = "mcp__openclaw__sessions_yield";
  const yieldHook = hooks?.PostToolUse?.find((hook) => !hook.matcher || new RegExp(hook.matcher).test(toolName));
  if (message.type === "control_request") {
    hooks = message.request.hooks;
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  } else if (message.type === "user" && ++inputs === 1 && yieldHook) {
    inputUuid = message.uuid;
    if (process.env.BACKGROUND === "yes") {
      send({ type: "system", subtype: "task_started", task_id: "background", task_type: "local_agent", is_backgrounded: true });
    }
    const request = { type: "control_request", request_id: "yield", request: { subtype: "hook_callback",
      callback_id: yieldHook.hookCallbackIds[0],
      input: { hook_event_name: "PostToolUse", tool_name: toolName } } };
    if (process.env.CANCEL === "yes") {
      process.stdout.write([request, { type: "control_cancel_request", request_id: "yield" }]
        .map((frame) => JSON.stringify(frame) + "\n").join(""));
    } else {
      send(request);
    }
  } else {
    const stopped = message.type === "control_response" && message.response.response.continue === false;
    send({ type: "result", subtype: "success", is_error: false,
      result: stopped ? "" : "No response requested.",
      ...(stopped && process.env.NOTIFICATION === "yes"
        ? { origin: { kind: "task-notification" }, user_message_uuid: inputUuid } : {}),
      ...(stopped ? { terminal_reason: "hook_stopped", stop_reason: "tool_use" } : {}) });
  }
}
`,
      { liveSession: harness.liveSession(), completeYieldTurn },
      {
        BACKGROUND: background ? "yes" : "no",
        NOTIFICATION: notification ? "yes" : "no",
        CANCEL: cancel ? "yes" : "no",
      },
    );
    const records = await collectClaudeCli(context);
    const result = records.find((record) => record.type === "result");
    expect(result).toMatchObject({
      subtype: "success",
      is_error: false,
      result: ending && !cancel ? "" : "No response requested.",
    });
    expect(result?.terminal_reason).toBeUndefined();
    if (notification) {
      expect(result?.openclaw_current_input_task).toBe(true);
    }
    if (cancel) {
      expect(completeYieldTurn).not.toHaveBeenCalled();
    }
    if (background) {
      expect(context.liveSession!.current()).toBeUndefined();
    } else {
      const handle = context.liveSession!.current();
      expect(handle?.isIdle()).toBe(true);
      expect(await collectClaudeCli(context)).toEqual([
        expect.objectContaining({ type: "result", result: "No response requested." }),
      ]);
      expect(context.liveSession!.current()).toBe(handle);
    }
  },
);

const steeringFixture = String.raw`
import { appendFileSync, watch } from "node:fs";
import { createInterface } from "node:readline";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
let hooks;
let inputs = 0;
let stopped = false;
process.stdin.on("end", () => {
  send({ type: "control_request", request_id: "late-yield", request: { subtype: "hook_callback", callback_id: "PostToolUse",
    input: { hook_event_name: "PostToolUse", tool_name: "mcp__openclaw__sessions_yield" } } });
  send({ type: "result", subtype: "success", is_error: false, result: "" });
});
const stop = watch("stop", () => {
  stop.close();
  if (process.env.MODE === "native") {
    const hook = hooks.PostToolUse.find((hook) => !hook.matcher || new RegExp(hook.matcher).test("mcp__openclaw__sessions_yield"));
    send({ type: "control_request", request_id: "yield", request: { subtype: "hook_callback", callback_id: hook.hookCallbackIds[0],
      input: { hook_event_name: "PostToolUse", tool_name: "mcp__openclaw__sessions_yield" } } });
  } else {
    send({ type: "system", subtype: "fixture_receipt" });
  }
});
const finish = watch("finish", () => {
  finish.close();
  send({ type: "result", subtype: "success", is_error: false, result: "", session_id: "fixture-session",
    ...(stopped ? { terminal_reason: "hook_stopped", stop_reason: "tool_use" } : {}) });
});
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    hooks = message.request.hooks;
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  } else if (message.type === "user") {
    appendFileSync("inputs", "input\n");
    if (++inputs === 1) {
      send({ type: "system", subtype: "init", session_id: "fixture-session", capabilities: ["msg_lifecycle_v1"] });
      send({ type: "command_lifecycle", state: "started", command_uuid: message.uuid });
      send({ type: "control_request", request_id: "prompt", request: { subtype: "hook_callback",
        callback_id: hooks.UserPromptSubmit[0].hookCallbackIds[0],
        input: { hook_event_name: "UserPromptSubmit", prompt: message.message.content, prompt_id: message.uuid } } });
    } else {
      send({ type: "command_lifecycle", state: "started", command_uuid: message.uuid });
    }
  } else if (message.type === "control_response") {
    if (message.response.request_id === "prompt") send({ type: "system", subtype: "fixture_ready" });
    if (message.response.request_id === "yield") {
      stopped = message.response.response.continue === false;
      send({ type: "system", subtype: "fixture_stopped", stopped });
    }
  }
});
`;

it.each(["native", "fallback"])(
  "does not consume steering after a committed %s stop",
  async (mode) => {
    let injection: CliBackendMessageInjection | undefined;
    let interrupt: CliBackendTurnInterrupt | undefined;
    let ending: Promise<void> | undefined;
    let nativeCompletionCalls = 0;
    const ready = createDeferred<void>();
    const stopped = createDeferred<void>();
    const context = await harness.context(
      steeringFixture,
      {
        liveSession: harness.liveSession(),
        completeYieldTurn: () => {
          nativeCompletionCalls += 1;
          return true;
        },
        registerMessageInjection: (value) => {
          injection = value;
        },
        registerTurnInterrupt: (value) => {
          interrupt = value;
        },
      },
      { MODE: mode },
    );
    await Promise.all(
      ["stop", "finish"].map((name) => writeFile(path.join(context.cwd, name), "")),
    );
    const records: Record<string, unknown>[] = [];
    const running = (async () => {
      for await (const record of executeClaudeCli(withClaudeCliTestDeadline(context))) {
        records.push(record);
        if (record.subtype === "fixture_ready") {
          ready.resolve();
        }
        if (record.subtype === "fixture_receipt") {
          if (!interrupt) {
            throw new Error("Missing fallback interrupt");
          }
          ending = interrupt.interrupt("source_reply");
          void ending.catch(() => {});
          stopped.resolve();
        }
        if (record.subtype === "fixture_stopped") {
          stopped.resolve();
        }
      }
    })();
    void running.catch(() => {});
    let accepted = false;
    try {
      await Promise.race([ready.promise, running]);
      if (!injection) {
        throw new Error("Missing steering capability");
      }
      await writeFile(path.join(context.cwd, "stop"), "stop");
      await Promise.race([stopped.promise, running]);
      accepted = await injection
        .queueMessage("Please answer this follow-up", async (submit) => submit())
        .then(
          () => true,
          () => false,
        );
    } finally {
      await writeFile(path.join(context.cwd, "finish"), "finish");
      await running;
      await ending;
    }
    const inputs = (await readFile(path.join(context.cwd, "inputs"), "utf8"))
      .trim()
      .split("\n").length;
    expect(nativeCompletionCalls).toBe(mode === "native" ? 1 : 0);
    expect({
      accepted,
      inputs,
      answers: records.filter((record) => record.type === "assistant").length,
    }).toEqual({ accepted: false, inputs: 1, answers: 0 });
  },
);

it("keeps genuine cancellation an error without emitting a successful yield result", async () => {
  const controller = new AbortController();
  const context = await harness.context(fixture, {
    liveSession: harness.liveSession(),
    abortSignal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
  });
  const results: Record<string, unknown>[] = [];
  const run = async () => {
    for await (const record of executeClaudeCli(withClaudeCliTestDeadline(context))) {
      if (record.type === "result") {
        results.push(record);
      }
      if (record.subtype === "fixture_ready") {
        controller.abort(new Error("genuine user cancellation"));
      }
    }
  };
  await expect(run()).rejects.toThrow("genuine user cancellation");
  expect(results).toEqual([]);
  expect(context.liveSession!.current()).toBeUndefined();
});
