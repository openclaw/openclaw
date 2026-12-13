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
  claudeBlockStart,
  claudeBlockStop,
  claudeMessageStart,
  claudeMessageStop,
  claudeStopHookFeedback,
  claudeStreamEvent,
  claudeTextDelta,
} from "./cli-output.test-helpers.js";
import { runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext } from "./cli-runner.test-helpers.js";
import { loadCliSessionHistoryMessages } from "./cli-runner/session-history.js";

const dirs = useSessionStoreTempDirs(afterAll, "cli-native-replies-");
afterAll(clearRuntimeConfigSnapshot);

// A real child process speaking Claude stream-json: it prints its records, then exits
// cleanly, exits with an error, or stays alive until the runner kills it.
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
    // `--include-partial-messages` snapshots carry an explicit null stop reason.
    ...(partial ? { stop_reason: null } : {}),
  },
});
const result = (sessionId: string, text: string) => ({
  type: "result",
  subtype: "success",
  result: text,
  session_id: sessionId,
});

async function createSession(name: string, preferFinalResult?: boolean) {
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
      ...(preferFinalResult !== undefined && {
        preferFinalResult,
        terminalReplyExpectation: "optional",
      }),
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
    // Stop as a user would: only after the reply has reached the live stream.
    const unsubscribe = onAgentEventForRun(runId, (event) => {
      if (stopWhenStreamed && JSON.stringify(event.data).includes(stopWhenStreamed)) {
        abort.abort();
      }
    });
    try {
      return await withTestRunAdmission(context.params, async (admitted) => {
        context.params.admittedRunContext = admitted;
        // Failed and stopped runs reject; history is the observable outcome.
        const operation = runPreparedCliAgent(context);
        return mode === "exit" ? await operation : await operation.catch(() => undefined);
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
  // The next turn binds a new native Claude session, as a CLI session reset does. Its
  // narration is recorded before a tool call that Claude keeps only in its own log.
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
  // chat.history merges canonical rows with the bound native-b log only: each reply shows
  // once, and the native tool call stays between the narration and the final answer.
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
  // A killed local process ends with an abort error, so the cut-off record has no
  // output to settle; the completed record still survives.
  expect(await session.history()).toEqual([{ text: "Once upon a time.", stop: "aborted" }]);
});

it("keeps a partial snapshot once when the CLI process is killed by Stop", async () => {
  const session = await createSession("partial-stop");
  await session.run([init("native-a"), reply("native-a", "a-1", "Hello", true)], "hang", "Hello");
  expect(await session.history()).toEqual([{ text: "Hello", stop: "aborted" }]);
});

const answer = "Three orders are due today.";
const ack = "HEARTBEAT_OK";
const repeatedAck = "HEARTBEAT_OK HEARTBEAT_OK";
const note = "Reading back.";
const attachment = "MEDIA:https://example.test/report.png";
const detail = "Two are already packed.";
const multiline = "Orders\nThree are due.";
const fullAnswer = detail + "\n\n" + answer;

it.each([
  ["projected repeat", note, answer, true, [answer], answer],
  ["multiline repeat", note, multiline, true, [multiline], multiline],
  ["shared prefix", note, answer, true, ["Three", answer], "Three"],
  ["interactive repeat", note, answer, false, [answer, note + "\n\n" + answer], answer],
  ["repeated continuation", detail, answer, true, [fullAnswer], fullAnswer],
  ["continuation", note, answer, true, [detail, answer], detail],
  ["empty continuation", note, "", true, [detail, note + "\n\n" + answer], detail],
  ["interactive continuation", note, answer, false, [detail, note + "\n\n" + answer], detail],
  ["hidden acknowledgement", answer, ack, true, [answer + "\n\n" + ack]],
  [
    "hidden continuation",
    answer,
    repeatedAck,
    true,
    [detail, answer + "\n\n" + repeatedAck],
    detail,
  ],
  ["mixed acknowledgement", note, ack + " " + answer, true, [ack + " " + answer]],
  ["announcement", note, answer, true, [answer]],
  ["authored attachment", attachment, answer, true, [attachment + "\n\n" + answer]],
  ["missing native passage", note, answer, true, [answer]],
  ["quiet chat", detail, answer, false, [fullAnswer]],
  ["empty result", note, "", true, [note + "\n\n" + answer]],
  ["silence", note, "NO_REPLY", true, []],
] as const)(
  "selects Claude tool-split delivery for %s",
  async (name, first, terminal, finalOnly, expected, earlier?: string) => {
    const session = await createSession(name.replaceAll(" ", "-"), finalOnly);
    const final = terminal || answer;
    const tool = { type: "tool_use", id: "toolu-1", name: "Read", input: {} };
    const records = [
      init("native-a"),
      ...(earlier ? [{ ...result("native-a", earlier), openclaw_interim_result: true }] : []),
      claudeMessageStart("message-step"),
      claudeBlockStart({ type: "text", text: "" }, 0),
      claudeTextDelta(first, 0),
      claudeBlockStop(0),
      ...(name === "missing native passage" ? [] : [reply("native-a", "step", first)]),
      claudeBlockStart(tool, 1),
      claudeBlockStop(1),
      {
        type: "assistant",
        session_id: "native-a",
        uuid: "step-tool",
        message: { id: "message-step", role: "assistant", content: [tool] },
      },
      claudeStreamEvent({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
      claudeMessageStop(),
      {
        type: "user",
        session_id: "native-a",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu-1", content: "ok" }],
        },
      },
      claudeMessageStart("message-a-3"),
      claudeBlockStart({ type: "text", text: "" }, 0),
      claudeTextDelta(final, 0),
      claudeBlockStop(0),
      reply("native-a", "a-3", final),
      claudeMessageStop(),
      result("native-a", terminal),
    ];
    const run = await session.run(records);
    expect(run?.meta.error).toBeUndefined();
    expect(run?.payloads?.map((payload) => payload.text) ?? []).toEqual(expected);
    if (earlier) {
      const { getReplyPayloadMetadata } = await import("../auto-reply/reply-payload.js");
      expect(
        run?.payloads?.map((payload) => getReplyPayloadMetadata(payload)?.assistantMessageIndex),
      ).toEqual(expected.map((_, index) => index));
    }
    expect(run?.meta.finalAssistantVisibleText).toBe(expected.length ? final : undefined);
    if (name === "missing native passage") {
      expect(await loadCliSessionHistoryMessages({ sessionTarget: session.target })).toMatchObject([
        { content: [{ text: first }], endTurn: false, excludeFromContext: true },
        { content: [{ text: answer }] },
      ]);
    }
  },
);
