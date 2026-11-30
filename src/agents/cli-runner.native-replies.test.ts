import path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { upsertSessionEntry } from "../plugin-sdk/session-store-runtime.js";
import type { CliBackendExecute } from "../plugins/cli-backend.types.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { withTestRunAdmission } from "./admitted-run-context.test-support.js";
import { claudeStreamEvent, claudeTextDelta } from "./cli-output.test-helpers.js";
import { runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext } from "./cli-runner.test-helpers.js";
import { loadCliSessionHistoryMessages } from "./cli-runner/session-history.js";

const dirs = useSessionStoreTempDirs(afterAll, "cli-native-replies-");
afterAll(clearRuntimeConfigSnapshot);

const reply = (uuid: string, text: string) => ({
  type: "assistant",
  session_id: "native-session",
  uuid,
  message: { id: "message-" + uuid, role: "assistant", content: [{ type: "text", text }] },
});

// Canonical history is what chat.history keeps after the native Claude session rotates away.
async function runFakeClaude(name: string, execute: CliBackendExecute, abort?: AbortController) {
  setRuntimeConfigSnapshot({});
  const root = dirs.make();
  const target = {
    agentId: "main",
    sessionId: name,
    sessionKey: `agent:main:${name}`,
    storePath: path.join(root, "agents/main/agent/openclaw-agent.sqlite"),
  };
  await upsertSessionEntry({ ...target, entry: { sessionId: name, updatedAt: Date.now() } });
  const context = buildPreparedCliRunContext({
    sessionTarget: target,
    workspaceDir: root,
    runId: name + "-run",
    timeoutMs: 30_000,
  });
  Object.assign(context.params, {
    config: {},
    storePath: target.storePath,
    persistAssistantTranscript: true,
    ...(abort ? { abortSignal: abort.signal } : {}),
  });
  Object.assign(context.preparedBackend.backend, {
    command: process.execPath,
    output: "jsonl",
    jsonlDialect: "claude-stream-json",
  });
  context.backendResolved.bundleMcp = false;
  context.executionTarget = { kind: "plugin", execute };
  await withTestRunAdmission(context.params, async (admitted) => {
    context.params.admittedRunContext = admitted;
    // The failure and Stop cases reject; history is the observable outcome.
    await runPreparedCliAgent(context).catch(() => undefined);
  });
  return (await loadCliSessionHistoryMessages({ sessionTarget: target })).map((message) => {
    const record = message as { content?: Array<{ text?: string }>; stopReason?: string };
    return { text: record.content?.map((block) => block.text).join(""), stop: record.stopReason };
  });
}

it("keeps a reply sent before the final one", async () => {
  const history = await runFakeClaude("before-final", async function* () {
    yield { type: "system", subtype: "init", session_id: "native-session" };
    yield reply("one", "Here is the diagnosis. Which option do you want?");
    yield reply("two", "Final answer.");
    yield { type: "result", subtype: "success", result: "Final answer." };
  });
  expect(history).toEqual([
    { text: "Here is the diagnosis. Which option do you want?", stop: "stop" },
    { text: "Final answer.", stop: "stop" },
  ]);
});

it("keeps a completed answer when the CLI fails afterwards", async () => {
  const history = await runFakeClaude("after-failure", async function* () {
    yield { type: "system", subtype: "init", session_id: "native-session" };
    yield reply("one", "The answer is 42.");
    throw new Error("fake Claude CLI exited");
  });
  expect(history).toEqual([{ text: "The answer is 42.", stop: "error" }]);
});

it("keeps completed and cut-off text once when the run is stopped", async () => {
  const abort = new AbortController();
  const history = await runFakeClaude(
    "after-stop",
    async function* () {
      yield { type: "system", subtype: "init", session_id: "native-session" };
      yield reply("one", "Once upon a time.");
      yield claudeStreamEvent({ type: "message_start", message: { id: "message-two" } });
      yield claudeTextDelta("The end was");
      abort.abort();
      const aborted = Promise.withResolvers<void>();
      setImmediate(aborted.resolve);
      await aborted.promise;
    },
    abort,
  );
  expect(history).toEqual([
    { text: "Once upon a time.", stop: "aborted" },
    { text: "The end was", stop: "aborted" },
  ]);
});

it("keeps a stopped partial snapshot once", async () => {
  const abort = new AbortController();
  const partial = reply("one", "Hello");
  const history = await runFakeClaude(
    "partial-stop",
    async function* () {
      yield { type: "system", subtype: "init", session_id: "native-session" };
      // `--include-partial-messages` snapshots carry an explicit null stop reason.
      yield { ...partial, message: { ...partial.message, stop_reason: null } };
      abort.abort();
      const aborted = Promise.withResolvers<void>();
      setImmediate(aborted.resolve);
      await aborted.promise;
    },
    abort,
  );
  expect(history).toEqual([{ text: "Hello", stop: "aborted" }]);
});
