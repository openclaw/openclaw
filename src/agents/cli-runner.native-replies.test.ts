import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { MemoryCliSessionHistoryIndex } from "../gateway/cli-session-history-index-memory.js";
import { onAgentEventForRun } from "../infra/agent-events.js";
import { upsertSessionEntry } from "../plugin-sdk/session-store-runtime.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { withTestRunAdmission } from "./admitted-run-context.test-support.js";
import {
  claudeStopHookFeedback,
  claudeStreamEvent,
  claudeTextDelta,
} from "./cli-output.test-helpers.js";
import { runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext } from "./cli-runner.test-helpers.js";
import { loadCliSessionHistoryMessages } from "./cli-runner/session-history.js";

const dirs = useSessionStoreTempDirs(afterAll, "cli-native-replies-");
afterAll(clearRuntimeConfigSnapshot);

const FAKE_CLAUDE = String.raw`
const fs = require("node:fs");
const [recordsFile, mode] = process.argv.slice(2);
for (const record of JSON.parse(fs.readFileSync(recordsFile, "utf8"))) {
  process.stdout.write(JSON.stringify(record) + "\n");
}
if (mode === "fail") process.exitCode = 1;
if (mode === "hang") setInterval(() => {}, 1000);
`;

const init = (sessionId: string) => ({ type: "system", subtype: "init", session_id: sessionId });
const reply = (sessionId: string, uuid: string, text: string, partial = false) => ({
  type: "assistant",
  session_id: sessionId,
  uuid,
  message: {
    id: "message-" + uuid,
    role: "assistant",
    content: [{ type: "text", text }],
    ...(partial ? { stop_reason: null } : {}),
  },
});
const result = (sessionId: string, text: string) => ({
  type: "result",
  subtype: "success",
  result: text,
  session_id: sessionId,
});

async function createSession(name: string) {
  setRuntimeConfigSnapshot({});
  const root = dirs.make();
  const target = {
    agentId: "main",
    sessionId: name,
    sessionKey: `agent:main:${name}`,
    storePath: path.join(root, "agents/main/agent/openclaw-agent.sqlite"),
  };
  await upsertSessionEntry({ ...target, entry: { sessionId: name, updatedAt: Date.now() } });
  const script = path.join(root, "fake-claude.cjs");
  await fs.writeFile(script, FAKE_CLAUDE);
  let turn = 0;
  const run = async (
    records: unknown[],
    mode: "exit" | "fail" | "hang" = "exit",
    stopWhenStreamed?: string,
    fast?: { fastMode: boolean | "auto"; fastModeStartedAtMs?: number },
  ) => {
    turn += 1;
    const recordsFile = path.join(root, `records-${turn}.json`);
    await fs.writeFile(recordsFile, JSON.stringify(records));
    const runId = `${name}-run-${turn}`;
    const context = buildPreparedCliRunContext({
      sessionTarget: target,
      workspaceDir: root,
      runId,
      timeoutMs: 30_000,
    });
    const abort = new AbortController();
    Object.assign(context.params, {
      config: {},
      storePath: target.storePath,
      persistAssistantTranscript: true,
      abortSignal: abort.signal,
      ...fast,
    });
    Object.assign(context.preparedBackend.backend, {
      command: process.execPath,
      args: [script, recordsFile, mode],
      input: "arg",
      sessionArgs: [],
      sessionMode: "none",
      modelArg: undefined,
      systemPromptWhen: "never",
    });
    context.backendResolved.bundleMcp = false;
    const unsubscribe = onAgentEventForRun(runId, (event) => {
      if (stopWhenStreamed && JSON.stringify(event.data).includes(stopWhenStreamed)) {
        abort.abort();
      }
    });
    try {
      return await withTestRunAdmission(context.params, async (admitted) => {
        context.params.admittedRunContext = admitted;
        return await runPreparedCliAgent(context).catch(() => undefined);
      });
    } finally {
      unsubscribe();
    }
  };
  const history = async () =>
    (await loadCliSessionHistoryMessages({ sessionTarget: target })).map((message) => {
      const record = message as { content?: Array<{ text?: string }>; stopReason?: string };
      return { text: record.content?.map((block) => block.text).join(""), stop: record.stopReason };
    });
  return { run, history, target };
}

it("keeps earlier replies across a native session rotation, in native order", async () => {
  const session = await createSession("rotation");
  await session.run([
    init("native-a"),
    reply("native-a", "a-1", "Here is the diagnosis. Which option do you want?"),
    reply("native-a", "draft", "Rejected draft.", true),
    claudeStreamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
    claudeStopHookFeedback,
    { type: "system", subtype: "notification", key: "stop-hook-error" },
    reply("native-a", "a-2", "First final."),
    result("native-a", "First final."),
  ]);
  const narratedAt = Date.now() + 1;
  await session.run([
    init("native-b"),
    {
      ...reply("native-b", "b-1", "Checking option two."),
      timestamp: new Date(narratedAt).toISOString(),
    },
    reply("native-b", "b-2", "Second final."),
    result("native-b", "Second final."),
  ]);
  expect(await session.history()).toEqual([
    { text: "Here is the diagnosis. Which option do you want?", stop: "stop" },
    { text: "First final.", stop: "stop" },
    { text: "Checking option two.", stop: "stop" },
    { text: "Second final.", stop: "stop" },
  ]);
  const local = await loadCliSessionHistoryMessages({ sessionTarget: session.target });
  const index = new MemoryCliSessionHistoryIndex();
  index.appendLocal(local.map((message, i) => ({ message, seq: i + 1 })));
  for (const [uuid, content, at] of [
    ["b-1", [{ type: "text", text: "Checking option two." }], narratedAt],
    ["b-tool", [{ type: "toolcall", id: "read-1", name: "Read", arguments: {} }], narratedAt + 1],
    ["b-2", [{ type: "text", text: "Second final." }], narratedAt + 2],
  ] as const) {
    index.appendImported({
      role: "assistant",
      content,
      timestamp: at,
      __openclaw: { importedFrom: "claude-cli", cliSessionId: "native-b", externalId: uuid },
    });
  }
  index.finish();
  expect(index.rows(0, index.count).map((row) => row.local_seq)).toEqual([1, 2, 3, null, 4]);
  index.close();
});

it("keeps a completed answer when the CLI process fails afterwards", async () => {
  const session = await createSession("failure");
  await session.run([init("native-a"), reply("native-a", "a-1", "The answer is 42.")], "fail");
  expect(await session.history()).toEqual([{ text: "The answer is 42.", stop: "error" }]);
});

it("keeps the completed reply when the CLI process is killed by Stop", async () => {
  const session = await createSession("stop");
  await session.run(
    [
      init("native-a"),
      reply("native-a", "a-1", "Once upon a time."),
      claudeStreamEvent({ type: "message_start", message: { id: "message-a-2" } }),
      claudeTextDelta("The end was"),
    ],
    "hang",
    "The end was",
  );
  expect(await session.history()).toEqual([{ text: "Once upon a time.", stop: "aborted" }]);
});

it("keeps a partial snapshot once when the CLI process is killed by Stop", async () => {
  const session = await createSession("partial-stop");
  await session.run([init("native-a"), reply("native-a", "a-1", "Hello", true)], "hang", "Hello");
  expect(await session.history()).toEqual([{ text: "Hello", stop: "aborted" }]);
});

it("reports a Fast refusal only for a run that launched with Fast", async () => {
  const session = await createSession("fast-refusal");
  // Claude Code 2.1.340 result for `--fast-mode on` on an account without usage credits,
  // trimmed to the fields OpenClaw reads.
  const declined = {
    ...result("native-fast", "one"),
    usage: { input_tokens: 2, output_tokens: 1, service_tier: "standard", speed: "standard" },
    fast_mode_state: "off",
    fast_mode_disabled_reason: "extra_usage_disabled",
  };
  const records = [init("native-fast"), reply("native-fast", "f-1", "one"), declined];

  const withFast = await session.run(records, "exit", undefined, { fastMode: true });
  expect(withFast?.meta.agentMeta?.fastModeDeclined).toEqual({
    runtime: "claude-cli",
    reason: "extra_usage_disabled",
  });
  const withoutFast = await session.run(records, "exit", undefined, { fastMode: false });
  expect(withoutFast?.meta.agentMeta).not.toHaveProperty("fastModeDeclined");
  // Auto past its Fast window launches at standard speed.
  const lateAuto = await session.run(records, "exit", undefined, {
    fastMode: "auto",
    fastModeStartedAtMs: 0,
  });
  expect(lateAuto?.meta.agentMeta).not.toHaveProperty("fastModeDeclined");
});
