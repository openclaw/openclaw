import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  formatCliImageTurnContext,
  hashCliImageTurnEntryId,
} from "../agents/cli-image-turn-correlation.js";
import * as stream from "../agents/cli-output.test-helpers.js";
import { resolveCliRestartRows } from "../agents/cli-runner/assistant-rows.js";
import {
  collectCliNativeReplies,
  persistCliAssistantTranscript,
} from "../agents/cli-runner/cli-run-transcript.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  loadTranscriptEvents,
  replaceSessionEntry,
  waitForSessionTranscriptProjection,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import type { ChatHistoryPageParams } from "../config/sessions/session-history-types.js";
import { readSessionHistoryPageInWorker } from "../config/sessions/session-history-worker-runtime.js";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { confirmPersistedSteerTargetRunId } from "../sessions/user-turn-transcript-updates.js";
import { extractAssistantTranscriptSourceText } from "../shared/chat-message-content.js";
import { OpenClawAgentDatabaseReadOnlyScope } from "../state/openclaw-agent-db-readonly-scope.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { readChatHistoryPageKernel } from "./chat-history-page-kernel.js";
import { CliSessionHistoryIndex } from "./cli-session-history-index.worker.js";
import * as claudeSource from "./cli-session-history.claude-snapshot.js";
import { readClaudeCliFallbackSeed } from "./cli-session-history.claude.js";
import { prepareCliSessionHistoryReader, type CliHistoryReaders } from "./cli-session-history.js";
import { claudeUser, cliMeta, withClaudeProjectsDir } from "./cli-session-history.test-support.js";
import { createReadonlySessionHistoryReader } from "./session-history-readonly-reader.js";
import { readChatHistoryMessageId, readChatHistoryMessageSeq } from "./session-history-tail.js";
import { sessionLog } from "./session-log.js";
import { archiveSessionTranscriptPaths } from "./session-transcript-files.fs.js";

async function historyFixture(state: OpenClawTestState, nativeId: string, sessionId: string) {
  const scope = {
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
    storePath: path.join(state.sessionsDir(), "sessions.json"),
  };
  const entry = {
    sessionId,
    updatedAt: 1,
    cliSessionBindings: { "claude-cli": { sessionId: nativeId } },
  };
  await replaceSessionEntry(scope, entry);
  const header = { type: "session", version: 3, id: sessionId };
  const setEvents = async (events: readonly Record<string, unknown>[]) => {
    await replaceTranscriptEvents(scope, [header, ...events]);
    await waitForSessionTranscriptProjection(scope);
  };
  const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
  const target = {
    transcript: { ...scope, sessionFile: scope.sessionKey },
    database: { agentId: database.agentId, path: database.path },
    entryValidationKey: scope.sessionKey,
  };
  const owner = new OpenClawAgentDatabaseReadOnlyScope();
  const readers = createReadonlySessionHistoryReader(target);
  return { scope, entry, header, setEvents, target, owner, readers };
}
type HistoryFixture = Awaited<ReturnType<typeof historyFixture>>;
type NativeFixture = Parameters<Parameters<typeof withClaudeProjectsDir>[0]>[0];

function withPagingHistory<T>(
  sessionId: string,
  run: (
    fixture: HistoryFixture & NativeFixture & { state: OpenClawTestState; nativeId: string },
  ) => Promise<T>,
) {
  return withOpenClawTestState({ scenario: "minimal" }, (state) =>
    withClaudeProjectsDir(async (nativeFixture) => {
      const nativeId = nativeFixture.sessionId;
      const fixture = await historyFixture(state, nativeId, sessionId);
      try {
        return await run({ ...fixture, ...nativeFixture, state, nativeId });
      } finally {
        fixture.owner.close();
      }
    }),
  );
}

function native(uuid: string, content = uuid, timestamp = 0, role = "assistant") {
  return JSON.stringify({
    type: role,
    uuid,
    timestamp: new Date(timestamp).toISOString(),
    message: { role, content },
  });
}

function local(
  id: string,
  parentId: string | null,
  content: string,
  timestamp?: number,
  role = "assistant",
) {
  return { type: "message", id, parentId, message: { role, content, timestamp } };
}

function historyParams(
  { scope, entry }: Pick<HistoryFixture, "scope" | "entry">,
  homeDir: string,
  max = 10,
): ChatHistoryPageParams {
  return {
    entry,
    provider: "claude-cli",
    sessionId: scope.sessionId,
    storePath: scope.storePath,
    sessionAgentId: scope.agentId,
    canonicalKey: scope.sessionKey,
    cliHistoryProjectsDir: path.join(homeDir, ".claude", "projects"),
    max,
    maxHistoryBytes: 64 * 1024,
    effectiveMaxChars: 4096,
    offset: undefined,
    messageId: undefined,
  };
}

async function withCliReader<T>(
  params: ReturnType<typeof historyParams>,
  readers: CliHistoryReaders,
  run: (cli: NonNullable<Awaited<ReturnType<typeof prepareCliSessionHistoryReader>>>) => Promise<T>,
) {
  const cli = await prepareCliSessionHistoryReader(params, readers);
  if (!cli) {
    throw new Error("Expected native history reader");
  }
  try {
    return await run(cli);
  } finally {
    cli.dispose();
  }
}

function readNativePage(params: ReturnType<typeof historyParams>, readers: CliHistoryReaders) {
  return withCliReader(params, readers, (cli) => readPreparedPage(params, cli));
}

function readPreparedPage(
  params: ReturnType<typeof historyParams>,
  cli: NonNullable<Awaited<ReturnType<typeof prepareCliSessionHistoryReader>>>,
) {
  return readChatHistoryPageKernel(params, {
    readers: cli.readers,
    readMessageSequence: cli.sequence,
    deferProfileDisplay: true,
  });
}

const textBlock = (text: string) => ({ type: "text", text });
function captured(uuid: string, id: string, ...content: Record<string, unknown>[]) {
  return { type: "assistant", uuid, message: { role: "assistant", id, content } };
}
function capturedFrames(lines: string) {
  const parse = (line: string): ReturnType<typeof captured> => JSON.parse(line);
  return lines.trim().split("\n").map(parse);
}
const numbered = "1. The note contains ...\n2. Two\n3. Three\n4. Four\n5. Five";
const captures = {
  twoTools: capturedFrames(String.raw`
{"type":"user","uuid":"78d8b4db","message":{"role":"user","content":"Inspect note.txt"}}
{"type":"assistant","uuid":"5ef96e56","parentUuid":"78d8b4db","message":{"role":"assistant","id":"check","content":[{"type":"thinking","thinking":""}]}}
{"type":"assistant","uuid":"d0ddeecd","parentUuid":"5ef96e56","message":{"role":"assistant","id":"check","content":[{"type":"text","text":"Checking the file."}]}}
{"type":"assistant","uuid":"14516918","parentUuid":"d0ddeecd","message":{"role":"assistant","id":"check","content":[{"type":"tool_use","id":"toolu_015V4sVobghh8xLQp7BvHuNU","name":"ToolSearch","input":{"query":"select:Read"}}]}}
{"type":"user","uuid":"search-result","parentUuid":"14516918","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_015V4sVobghh8xLQp7BvHuNU","content":"Read"}]}}
{"type":"assistant","uuid":"f5bbb00e","parentUuid":"search-result","message":{"role":"assistant","id":"inspect","content":[{"type":"thinking","thinking":""}]}}
{"type":"assistant","uuid":"b7f09d0a","parentUuid":"f5bbb00e","message":{"role":"assistant","id":"inspect","content":[{"type":"tool_use","id":"toolu_011DvF8GpUgqGd47qbHRgTVo","name":"Read","input":{"file_path":"note.txt"}}]}}
{"type":"user","uuid":"read-result","parentUuid":"b7f09d0a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_011DvF8GpUgqGd47qbHRgTVo","content":"five lines"}]}}
`),
  progressRun: capturedFrames(String.raw`
{"type":"user","uuid":"78d8b4db","message":{"role":"user","content":"Inspect note.txt"}}
{"type":"assistant","uuid":"a9a170ae","parentUuid":"78d8b4db","message":{"role":"assistant","id":"start","content":[{"type":"thinking","thinking":""}]}}
{"type":"assistant","uuid":"check","parentUuid":"a9a170ae","message":{"role":"assistant","id":"start","content":[{"type":"text","text":"Checking the file."}]}}
{"type":"assistant","uuid":"search","parentUuid":"check","message":{"role":"assistant","id":"start","content":[{"type":"tool_use","id":"toolu_01EdWiQeakig7ezwgGTi2wdS","name":"ToolSearch","input":{}}]}}
{"type":"user","uuid":"found","parentUuid":"search","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_01EdWiQeakig7ezwgGTi2wdS","content":"Read"}]}}
{"type":"assistant","uuid":"plan","parentUuid":"found","message":{"role":"assistant","id":"progress","content":[{"type":"thinking","thinking":""}]}}
{"type":"assistant","uuid":"send","parentUuid":"plan","message":{"role":"assistant","id":"progress","content":[{"type":"tool_use","id":"toolu_01EaffMXs1u82Y3RnrkkH7N7","name":"mcp__openclaw__message","input":{"action":"send","message":"Progress: starting the file check.","final":false}}]}}
{"type":"user","uuid":"sent","parentUuid":"send","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_01EaffMXs1u82Y3RnrkkH7N7","content":"sent"}]}}
{"type":"assistant","uuid":"d1d4cddc","parentUuid":"sent","message":{"role":"assistant","id":"msg_011CiaxKbL45eieneyfs2Hb2","content":[{"type":"tool_use","id":"toolu_01KCSYLZFxqSnrQ4t9WZt6Hz","name":"Read","input":{"file_path":"note.txt"}}]}}
{"type":"user","uuid":"read-result","parentUuid":"d1d4cddc","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_01KCSYLZFxqSnrQ4t9WZt6Hz","content":"five lines"}]}}
`),
  haiku: capturedFrames(String.raw`
{"type":"assistant","uuid":"c15eae5e-32ea-4719-9384-82bc569f2cf4","message":{"role":"assistant","id":"msg_011Ciad2cW4TWLFHgGn6LKDf","content":[{"type":"thinking","thinking":""}]}}
{"type":"assistant","uuid":"6edb4fbb-4ba6-4f44-81ba-09fd54a52226","message":{"role":"assistant","id":"msg_011Ciad2cW4TWLFHgGn6LKDf","content":[{"type":"text","text":"Checking the file."}]}}
{"type":"assistant","uuid":"39e6620f-c8fe-4ef6-85db-3291dff6c057","message":{"role":"assistant","id":"msg_011Ciad2cW4TWLFHgGn6LKDf","content":[{"type":"tool_use","id":"toolu_01EuHvyRPA6HeBXorjGAeXdx","name":"Read","input":{"file_path":"note.txt"},"caller":{"type":"direct"}}]}}
{"type":"user","uuid":"deffed21-383d-4f36-a53b-1ef970e54d35","message":{"role":"user","id":null,"content":[{"tool_use_id":"toolu_01EuHvyRPA6HeBXorjGAeXdx","type":"tool_result","content":"1\talpha line\n2\tbeta line\n3\t"}]}}
{"type":"assistant","uuid":"25d5beab-f49e-4847-9981-f931faeb8dbc","message":{"role":"assistant","id":"msg_011Ciad2iJ4q8dKGc92cdHZg","content":[{"type":"thinking","thinking":""}]}}
{"type":"assistant","uuid":"d2579b69-3579-4053-8463-bd57bb9df07f","message":{"role":"assistant","id":"msg_011Ciad2iJ4q8dKGc92cdHZg","content":[{"type":"text","text":"It has two lines."}]}}
`),
  loopback: capturedFrames(String.raw`
{"type":"assistant","uuid":"3d1761a7-8bce-4cc5-bc52-6dace06134ef","message":{"role":"assistant","id":"msg_a94706678b5c4f3897b418b3fcf1676a","content":[{"type":"text","text":"Checking."}]}}
{"type":"assistant","uuid":"df52f975-a7a5-4c8d-b2af-65b46f38c648","message":{"role":"assistant","id":"msg_a94706678b5c4f3897b418b3fcf1676a","content":[{"type":"tool_use","id":"toolu_read_fixture","name":"mcp__openclaw__read","input":{"path":"note.txt"}}]}}
{"type":"assistant","uuid":"b377c01b-df3f-4f37-a391-ad2f565f89b8","message":{"role":"assistant","id":"msg_a94706678b5c4f3897b418b3fcf1676a","content":[{"type":"text","text":"Ready."}]}}
{"type":"user","uuid":"784f630b-c370-43d8-900c-904f219ad351","message":{"role":"user","id":null,"content":[{"type":"tool_result","tool_use_id":"toolu_read_fixture","content":"captured result"}]}}
{"type":"assistant","uuid":"fb238318-5bcb-48c7-a8f4-750f1e90b621","message":{"role":"assistant","id":"msg_6b1b45a2b8a34b7fb78136e312491593","content":[{"type":"tool_use","id":"toolu_send_fixture","name":"mcp__openclaw__message","input":{"action":"send","message":"Ready.","final":false}}]}}
{"type":"user","uuid":"90ff4d01-d521-46ad-a9d6-1c3f1695d9a2","message":{"role":"user","id":null,"content":[{"type":"tool_result","tool_use_id":"toolu_send_fixture","content":"captured result"}]}}
{"type":"assistant","uuid":"e57f7319-f21d-4dad-ac36-ef916f5be910","message":{"role":"assistant","id":"msg_a31d57d609be4286b23e5beb91a70e61","content":[{"type":"text","text":"Working."}]}}
`),
};
const call = { type: "tool_use", id: "read-1", name: "Read", input: {} };
const readResult = { type: "tool_result", tool_use_id: call.id, content: "done" };
const { twoTools, loopback } = captures;
const report = { ...loopback[5]!, parentUuid: twoTools[6]!.uuid };
const parallel = [...twoTools.slice(0, 5), loopback[4]!, twoTools[6]!, report, twoTools[7]!];
it("pairs parallel calls and mixed records in a normal Claude session", () =>
  withClaudeProjectsDir(async ({ filePath, readMessages, sessionId, projectsDir }) => {
    const note = textBlock("Checking.");
    const mixed = captured("mixed", "response", note, call);
    const calls = [...parallel.slice(-4), mixed, claudeUser([readResult], { uuid: "done" })];
    await fs.writeFile(filePath, calls.map((row) => JSON.stringify(row)).join("\n"));
    const pair = (id: string) => [{ id }, { type: "tool_result", tool_use_id: id }];
    const read = pair("toolu_011DvF8GpUgqGd47qbHRgTVo");
    const expected = [pair("toolu_send_fixture"), read, [note, ...pair(call.id)]];
    expect((await readMessages()).map((row) => row.content)).toMatchObject(expected);
    const seed = await readClaudeCliFallbackSeed({ cliSessionId: sessionId, projectsDir });
    expect(seed?.recentTurns.map((row) => row.content)).toMatchObject(expected);
  }));
const variants = {
  ...captures,
  parallel,
  only: loopback.slice(-3, -1),
  missing: loopback.slice(-3),
};
const workerCases = [
  ["ToolSearch then Read before a delta-only reply on forced restart", "twoTools", "partial"],
  ["hidden thinking parent after Read", "twoTools", "hidden"],
  ["progress then Read then hidden thinking parent", "progressRun", "hidden"],
  ["progress pairs the Read result and activity once", "parallel", "partial"],
  ["reopen before resume writes anything", "loopback", "first"],
  ["delivery only", "only", "first"],
] as const;
const readerCases = [
  ["live Haiku", "haiku", "page"],
  ["later repeated progress receipt", "loopback", "page"],
  ["progress then same CLI session", "loopback", "resume"],
  ["bound second turn after prior checkpoint", "loopback", "prior"],
  ["unflushed restart turn", "missing", "page"],
  ["unflushed restart without initial delta", "missing", "nativeFirst"],
] as const;

function tokens(messages: unknown[]) {
  return messages.map(asOptionalRecord).flatMap((row) => {
    if (row?.role !== "assistant") {
      return [];
    }
    const blocks = Array.isArray(row.content) ? row.content : [{ type: "text", text: row.content }];
    return blocks
      .map(asOptionalRecord)
      .flatMap((b) => (b?.type === "toolcall" ? [b.id] : b?.type === "text" ? [b.text] : []));
  });
}
const texts = (messages: unknown[]) =>
  messages.map(extractAssistantTranscriptSourceText).filter(Boolean);

it("preserves the captured interleaving: main-written legacy", () =>
  withPagingHistory("cli-legacy", async (fixture) => {
    const { owner, target, readers, homeDir, filePath, setEvents, scope, nativeId } = fixture;
    const raw = String.raw`{"role":"assistant","openclawDelivery":{"mediaUrls":[]},"content":[{"type":"text","text":"Status.\n\n**Ready.**"}],"api":"openclaw-transcript","provider":"openclaw","model":"delivery-mirror","usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1798753735019,"idempotencyKey":"delivered","__openclaw":{"runId":"legacy-run","importedFrom":"claude-cli","cliSessionId":"${nativeId}","externalId":"ready"}}`;
    const message = expectDefined(asOptionalRecord(JSON.parse(raw)), "main-written mirror");
    const mirror = { type: "message", id: "mirror", parentId: null, message };

    const read = () =>
      owner.run(target.database, () => readNativePage(historyParams(fixture, homeDir), readers));
    await setEvents([mirror]);
    const replies = [native("status", "Status.", 1000), native("ready", "Ready.", 2000)];
    await fs.writeFile(filePath, replies.join("\n"));
    const original = ["Status.", "Ready.", "Status.\n\n**Ready.**"];
    for (let i = 0; i < 2; i++) {
      const { messages } = await read();
      expect(messages.map(readChatHistoryMessageId)).toEqual(["status", "ready", "mirror"]);
      expect(messages.map(extractAssistantTranscriptSourceText)).toEqual(original);
    }
    await fs.appendFile(filePath, "\n" + native("separate", "Separate.", 2001));
    const ids = { runId: "new-run", cliToolUseId: "new-send", cliAssistantId: "new-call" };
    const meta = { ...cliMeta("new-receipt", nativeId), ...ids };
    const second = local("new-mirror", "mirror", "Ready.", 2001);
    const delivery = { ...message, ...second.message, idempotencyKey: second.id, __openclaw: meta };
    await setEvents([mirror, { ...second, message: delivery }]);
    const expected = ["Status.", "Ready.", "Separate.", "Status.\n\n**Ready.**", "Ready."];
    expect((await read()).messages.map(extractAssistantTranscriptSourceText)).toEqual(expected);
    expect(await loadTranscriptEvents(scope)).toContainEqual(expect.objectContaining({ message }));
  }));

it.each(["leading", "mixed", "separate"])(
  "places native Read between text blocks or leading: %s",
  (kind) =>
    withPagingHistory("record-order", async (fixture) => {
      const { nativeId, owner, target, readers, homeDir, scope } = fixture;
      const [first, last] = [textBlock("Checking."), textBlock("Ready.")] as const;
      const leading = kind === "leading",
        separate = kind === "separate";
      const content = leading ? [call, first, last] : [first, call, last];
      const receipt = claudeUser([readResult], { uuid: "receipt" });
      const record = captured("record", "response", ...content);
      const frames = separate ? loopback.slice(0, 4) : [record, receipt];
      const lines = frames.map((frame) =>
        JSON.stringify({ ...frame, timestamp: new Date(1000).toISOString() }),
      );
      await fs.writeFile(fixture.filePath, lines.join("\n"));
      const saved = (part: typeof first, i: number) => {
        const id = separate ? loopback[i]!.uuid : "record";
        const meta = { ...cliMeta(id, nativeId), runId: "run", cliRestart: true };
        const ids = separate || i ? {} : { cliToolUseIds: [call.id] };
        const cliBlockIndex = content.indexOf(part);
        const info = { ...meta, cliBlockIndex, cliStreamPosition: cliBlockIndex, ...ids };
        const message = {
          role: "assistant",
          timestamp: 2000 + i,
          content: [part],
          __openclaw: info,
        };
        return { type: "message", id: String(i), parentId: i ? "0" : null, message };
      };
      await fixture.setEvents([saved(first, 0), saved(last, 2)]);
      const params = historyParams(fixture, homeDir);
      const toolCallId = separate ? "toolu_read_fixture" : call.id;
      const order = [first.text, last.text];
      order.splice(leading ? 0 : 1, 0, toolCallId);
      await owner.run(target.database, () =>
        withCliReader(params, readers, async (cli) => {
          const limits = { offset: 0, maxMessages: 10, maxBytes: 65536 };
          const raw = await cli.readers.readSessionMessagesPageWithStatsAsync(scope, limits);
          expect(tokens(raw.messages)).toEqual(order);
          if (!separate) {
            const pair = [{ id: call.id, name: call.name }, readResult];
            expect(raw.messages[0]).toMatchObject({
              content: leading ? [...pair, first] : [first, ...pair],
            });
          }
          const page = await readPreparedPage(params, cli);
          expect(texts(page.messages)).toEqual([first.text, last.text]);
          const complete = { toolCallId, phase: "end", status: "completed" };
          expect(page.activity?.flatMap((a) => a.items)).toMatchObject([complete]);
        }),
      );
    }),
);

it.each(["absent fork checkpoint", "missing native history"])(
  "returns local rows without scanning for %s",
  (reason) =>
    withPagingHistory("fallback", async (fixture) => {
      const { owner, readers, target, nativeId: sessionId, filePath } = fixture;
      await fixture.setEvents([local("one", null, "Local.")]);
      const params = historyParams(fixture, fixture.homeDir);
      const missing = reason === "missing native history";
      if (missing) {
        await fs.unlink(filePath);
      } else {
        await fs.writeFile(filePath, native("unrelated", "Other."));
        const fork = { sessionId, forkNextResume: true as const, resumeCheckpointId: "absent" };
        params.entry = { ...fixture.entry, cliSessionBindings: { "claude-cli": fork } };
      }
      using pages = vi.spyOn(readers, "readSessionMessagesPageWithStatsAsync");
      await owner.run(target.database, async () => {
        for (let i = 0; i < 2; i++) {
          expect(await prepareCliSessionHistoryReader(params, readers)).toBeUndefined();
        }
        expect(pages).not.toHaveBeenCalled();
        const options = { readers, deferProfileDisplay: true };
        const page = await readChatHistoryPageKernel(params, options);
        expect(texts(page.messages)).toEqual(["Local."]);
        if (missing) {
          await fs.writeFile(filePath, native("new", "New."));
          expect((await readNativePage(params, readers)).messages).toHaveLength(2);
        }
      });
    }),
);

type Scenario = (typeof workerCases | typeof readerCases)[number];
async function replay(
  fixture: HistoryFixture & NativeFixture,
  capture: Scenario[1],
  mode: Scenario[2],
) {
  const { scope, target, sessionId: session_id, homeDir: workspaceDir, filePath } = fixture;
  const sent = capture === "progressRun";
  const hidden = mode === "hidden";
  const missing = capture === "missing";
  const delivery = sent ? "Progress: starting the file check." : "Ready.";
  const sendId = sent ? "toolu_01EaffMXs1u82Y3RnrkkH7N7" : "toolu_send_fixture";
  const binding = { sessionId: session_id, resumeCheckpointId: "prior" };
  const cliSessionBinding = missing || mode === "prior" ? binding : { sessionId: session_id };
  const targetParams = { ...target.transcript, workspaceDir, cliSessionBinding };
  const turn = { runId: "captured", prompt: "hi", config: {}, timeoutMs: 1000 };
  const backend = { provider: "claude-cli", persistAssistantTranscript: true };
  const runParams = { ...targetParams, ...turn, ...backend };
  const frames = variants[capture].map((frame, i) =>
    Object.assign({ session_id, timestamp: new Date(1000 + i).toISOString() }, frame),
  );
  const msg = sent ? "msg_011CiaxKqwsyf8NeQH8Pa1j1" : "msg_011CiawjJfVrJw2dMYWtubk7";
  if (hidden) {
    const thinking = { type: "thinking", thinking: "" };
    const record = captured(sent ? "13139d5a" : "099ce72b", msg, thinking);
    const parent = { ...record, parentUuid: "read-result", isMeta: true, session_id };
    frames.push({ ...parent, timestamp: new Date(1009).toISOString() });
  }
  const flushed = frames.filter((f) => f.uuid !== "e57f7319-f21d-4dad-ac36-ef916f5be910");
  const log = missing
    ? native("prior", "Earlier.", 1)
    : flushed.map((f) => JSON.stringify(f)).join("\n");
  const prior = mode === "prior" ? native("prior", "Earlier.", 1) + "\n" : "";
  await fs.writeFile(filePath, prior + log);
  const mirror = capture !== "haiku" && capture !== "twoTools";
  const idempotencyKey = "captured-delivery";
  if (mirror) {
    const entry = { ...scope, expectedSessionId: scope.sessionId, runId: runParams.runId };
    const send = { ...entry, idempotencyKey, text: delivery };
    expect((await appendAssistantMessageToSessionTranscript(send)).ok).toBe(true);
  }
  const { callbacks, replies } = collectCliNativeReplies(runParams, "fixture");
  const parser = stream.createClaudeParser(callbacks);
  const note = stream.claudeMessageStart("msg_a94706678b5c4f3897b418b3fcf1676a");
  const prefix = missing && mode === "page" ? [note, stream.claudeTextDelta("Checking.", 0)] : [];
  const start = stream.claudeMessageStart(hidden ? msg : "partial");
  const delta = stream.claudeTextDelta(numbered, hidden ? 1 : 0);
  const suffix = hidden || mode === "partial" ? [start, delta] : [];
  stream.finishCliFrames(parser, ...prefix, ...frames, ...suffix);
  const tail = mode === "resume" || mode === "prior" ? ["Second.", "Third.", "Fourth."] : [];
  if (tail.length) {
    const next = captured("next-record", "tail-response", ...tail.slice(0, 2).map(textBlock));
    const last = captured("last-record", "end-response", textBlock("Fourth."));
    stream.finishCliFrames(parser, next, last);
  }
  const output = expectDefined(parser.getOutput(), "captured interruption");
  if (mirror) {
    const externalId = sent ? "sent" : loopback[5]!.uuid;
    if (mode === "page") {
      output.sourceReplyCheckpoint = { mirrorKey: idempotencyKey, resultId: externalId };
      for (const block of output.restartBlocks ?? []) {
        if (block.kind === "tool" && block.toolUseId === "toolu_read_fixture") {
          block.resultId = externalId;
        }
      }
    }
    const cliAssistantId = sent ? "send" : loopback[4]!.uuid;
    const callIds = { cliToolUseId: sendId, cliAssistantId };
    const nativeIdentity = { cliSessionId: session_id, externalId, ...callIds };
    const wrong = { ...nativeIdentity, cliToolUseId: "other-call" };
    output.deliveryCheckpoints = [
      { sourceReplyCheckpointKey: "wrong", nativeIdentity: wrong },
      { sourceReplyCheckpointKey: idempotencyKey, nativeIdentity },
    ];
  }
  const rows = resolveCliRestartRows(output, replies);
  if (hidden) {
    const text = rows.filter((r) => r.text);
    const parents = sent ? ["a9a170ae", "13139d5a"] : ["5ef96e56", "099ce72b"];
    expect(text.map((r) => r.restartPreviousId)).toEqual(parents);
    expect(text.map((r) => r.restartPosition)).toEqual(sent ? [0, 4] : [0, 3]);
  }
  const sends = rows.filter((r) => r.sourceReplyCheckpointKey);
  expect(sends.map((r) => r.nativeIdentity?.cliToolUseId)).toEqual(mirror ? [sendId] : []);
  if (mode === "page" && capture === "loopback" && sends[0]) {
    sends[0].restartPreviousId = loopback[2]!.uuid;
  }
  const write = { runParams, modelId: "fixture", stopReason: "aborted" as const };
  for (const row of rows) {
    await persistCliAssistantTranscript({ ...write, ...row });
  }
  return { sent, hidden, sendId, delivery, tail, missing, log };
}

it.each(workerCases)("preserves the captured interleaving: %s", (_name, capture, mode) =>
  withPagingHistory("captured-restart", async (fixture) => {
    const { filePath, scope, owner, target, readers } = fixture;
    const { sent, hidden, sendId, delivery, log } = await replay(fixture, capture, mode);
    const pageParams = historyParams(fixture, fixture.homeDir, 30);
    setRuntimeConfigSnapshot({});
    await waitForSessionTranscriptProjection(scope);
    const { sessionId, storePath } = scope;
    const read = (max = 20, entry: ChatHistoryPageParams["entry"] = fixture.entry) => {
      const params = { ...pageParams, sessionId, storePath, entry, max };
      return readSessionHistoryPageInWorker({ kind: "rpc", params });
    };
    const { messages, activity, pagination } = await read();
    const tools = activity?.flatMap((a) => a.items.map((item) => item.toolCallId));
    if (mode === "first") {
      const only = capture === "only";
      if (!only) {
        const unbound = await read(20, { sessionId, updatedAt: 1 });
        expect(texts(unbound.messages)).toEqual(["Checking.", "Ready.", "Ready.", "Working."]);
        expect(unbound.activity ?? []).toEqual([]);
        const session = "rebound";
        const next = path.join(path.dirname(filePath), session + ".jsonl");
        const later = native(loopback[0]!.uuid, "Later.", 4e12);
        await fs.writeFile(next, [native("previous", "Earlier.", 1), later].join("\n"));
        const cliSessionBindings = { "claude-cli": { sessionId: session } };
        const rebound = await read(20, { ...fixture.entry, cliSessionBindings });
        expect(texts(rebound.messages)).toEqual(["Earlier.", ...texts(unbound.messages), "Later."]);
        expect(rebound.activity ?? []).toEqual([]);
      }
      expect(tools ?? []).toContain(only ? sendId : "toolu_read_fixture");
      expect(messages.map(readChatHistoryMessageId)).toContain(loopback[only ? 4 : 1]!.uuid);
      expect((await read(1)).pagination?.totalMessages).toBe(pagination?.totalMessages);
      return;
    }
    const readId = sent ? "toolu_01KCSYLZFxqSnrQ4t9WZt6Hz" : "toolu_011DvF8GpUgqGd47qbHRgTVo";
    const search = sent ? "toolu_01EdWiQeakig7ezwgGTi2wdS" : "toolu_015V4sVobghh8xLQp7BvHuNU";
    const overlap = capture === "parallel";
    const ids = [search, ...(sent || overlap ? [sendId] : []), readId];
    expect(tools).toEqual(ids);
    const users = messages.filter((row) => asOptionalRecord(row)?.role === "user");
    expect(users.map(readChatHistoryMessageId)).toEqual(["78d8b4db"]);
    const readUuid = sent ? "d1d4cddc" : "b7f09d0a";
    const readRow = messages.find((row) => readChatHistoryMessageId(row) === readUuid);
    const result = { type: "tool_result", tool_use_id: readId };
    expect(readRow).toMatchObject({ content: [{ id: readId }, result] });
    const calls = sent ? [search, sendId, delivery, readId] : ids;
    const middle = overlap ? [...calls, delivery] : calls;
    const expected = ["Checking the file.", ...middle, numbered];
    expect(tokens(messages)).toEqual(expected);
    const resume = native("next", "Resumed.", 2000);
    await fs.appendFile(filePath, "\n" + resume);
    expect(tokens((await read()).messages)).toEqual([...expected, "Resumed."]);
    if (!hidden) {
      return;
    }
    const meta = (row: unknown) => asOptionalRecord(asOptionalRecord(row)?.["__openclaw"]);
    const rowIds = messages.map((r) => meta(r)?.cliStreamPosition ?? readChatHistoryMessageId(r));
    const progressIds = ["78d8b4db", "a9a170ae", 0, "search", "plan", "send", 2, readUuid, 4];
    const plainIds = ["78d8b4db", "5ef96e56", 0, "14516918", "f5bbb00e", readUuid, 3];
    expect(rowIds).toEqual(sent ? progressIds : plainIds);
    const label = "CLI restart history: unresolved parents";
    const project = () => owner.run(target.database, () => readNativePage(pageParams, readers));
    using debug = vi.spyOn(sessionLog, "debug");
    await project();
    expect(debug).not.toHaveBeenCalledWith(label, expect.anything());
    const prefix = log.slice(0, log.lastIndexOf("\n") + 1);
    const parent = native(sent ? "13139d5a" : "099ce72b", "Between.", 1600);
    await fs.writeFile(filePath, prefix + parent);
    const anchored = ["Checking the file.", ...middle, "Between.", numbered];
    expect(tokens((await read()).messages)).toEqual(anchored);
    await fs.writeFile(filePath, prefix + resume);
    expect(tokens((await read()).messages)).toEqual([...expected, "Resumed."]);
    await project();
    expect(debug).toHaveBeenCalledWith(label, { unresolvedParents: 1 });
  }),
);

it.each(readerCases)("reads the captured interleaving: %s", (_name, capture, mode) =>
  withPagingHistory("bound-restart", async (fixture) => {
    const { filePath, scope, owner, target, readers } = fixture;
    const { sendId, tail, missing } = await replay(fixture, capture, mode);
    const pageParams = historyParams(fixture, fixture.homeDir, 30);
    const resumed = tail.length > 0;
    if (resumed || missing) {
      const user = native("later-user", "Continue", 1500, "user");
      const answer = native("later-reply", "Resume complete.", 2000);
      await fs.appendFile(filePath, ["", user, answer].join("\n"));
    }
    await waitForSessionTranscriptProjection(scope);
    const readId = capture === "haiku" ? "toolu_01EuHvyRPA6HeBXorjGAeXdx" : "toolu_read_fixture";
    const expected = missing
      ? ["Ready.", "Working."]
      : capture === "haiku"
        ? ["Checking the file.", readId, "It has two lines."]
        : ["Checking.", readId, "Ready.", sendId, "Ready.", "Working.", ...tail];
    if (missing && mode === "page") {
      expected.unshift("Checking.");
    }
    if (missing || mode === "prior") {
      expected.unshift("Earlier.");
    }
    if (resumed || missing) {
      expected.push("Resume complete.");
    }
    const verify = () =>
      withCliReader(pageParams, readers, async (cli) => {
        const limits = { maxMessages: 30, maxBytes: 65536 };
        const get = (offset: number) =>
          cli.readers.readSessionMessagesPageWithStatsAsync(scope, { offset, ...limits });
        const raw = await get(0);
        expect(tokens(raw.messages)).toEqual(expected);
        const sequence = Array.from({ length: raw.messages.length - 2 }, (_, i) => i + 1);
        expect((await get(2)).messages.map(cli.sequence)).toEqual(sequence);
        const page = await readPreparedPage(pageParams, cli);
        const shown = expected.filter((item) => item !== readId && item !== sendId);
        if (resumed || missing) {
          shown.splice(-1, 0, "Continue");
        }
        expect(texts(page.messages)).toEqual(shown);
        if (missing) {
          expect(page.activity ?? []).toEqual([]);
          return;
        }
        const items =
          page.activity?.flatMap((a) => a.items).filter((item) => item.toolCallId === readId) ?? [];
        const complete = { toolCallId: readId, phase: "end", status: "completed" };
        expect(items).toMatchObject([complete]);
      });
    await owner.run(target.database, verify);
    await owner.run(target.database, verify);
  }),
);

it.each([
  ["covered", ["saved"]],
  ["indented prefix", ["prefix", "saved"]],
  ["mixed prefix", ["prefix", "saved"]],
  ["multiple text blocks", ["saved"]],
  ["trailing thinking", ["saved"]],
  ["interleaved thinking", ["checkpoint", "saved"]],
  ["later repetition", ["earlier", "saved", "later"]],
  ["last block only", ["prefix", "saved"]],
  ["partial", ["prefix", "saved"]],
  ["another response", ["prefix", "saved"]],
  ["another session", ["prefix", "answer", "saved"]],
  ["another answer", ["prefix", "saved"]],
] as const)(
  "reconciles the native prefix of a completed Claude answer: %s",
  async (mode, expected) => {
    await withPagingHistory("cli-complete", async (fixture) => {
      const trailing =
        mode === "trailing thinking" || mode === "last block only" || mode === "mixed prefix";
      const saved = local(
        "saved",
        mode === "later repetition" ? "earlier" : null,
        mode === "another answer" || mode === "last block only" ? "Ready." : "Status:Ready.",
        3000,
      );
      await fixture.setEvents([
        ...(mode === "later repetition" ? [local("earlier", null, "Ready.", 500)] : []),
        {
          ...saved,
          message: {
            ...saved.message,
            idempotencyKey: "cli-assistant:finished",
            __openclaw: cliMeta(
              trailing ? "checkpoint" : "answer",
              mode === "another session" ? "another-cli" : fixture.nativeId,
            ),
          },
        },
      ]);
      const block = (uuid: string, id: string, text: string) =>
        JSON.stringify({
          type: "assistant",
          uuid,
          timestamp: new Date(1000).toISOString(),
          message: {
            role: "assistant",
            id,
            content:
              mode === "multiple text blocks" && uuid === "prefix"
                ? [
                    { type: "text", text: "Sta" },
                    { type: "text", text: "tus:" },
                  ]
                : [
                    ...(mode === "mixed prefix" && uuid === "prefix"
                      ? [{ type: "thinking", thinking: "Internal." }]
                      : []),
                    { type: "text", text },
                  ],
          },
        });
      const lines = [
        block(
          "prefix",
          mode === "another response" ? "previous" : "same",
          mode === "indented prefix" ? "    Status:" : "Status:",
        ),
      ];
      if (mode !== "partial") {
        lines.push(block("answer", "same", "Ready."));
      }
      if (mode === "later repetition") {
        lines.push(native("later", "Ready.", 4000));
      }
      if (trailing || mode === "interleaved thinking") {
        lines.splice(
          trailing ? lines.length : 1,
          0,
          JSON.stringify({
            type: "assistant",
            uuid: "checkpoint",
            timestamp: new Date(2000).toISOString(),
            message: {
              role: "assistant",
              id: "same",
              content: [{ type: "thinking", thinking: "Internal." }],
            },
          }),
        );
      }
      await fs.writeFile(fixture.filePath, lines.join("\n"));
      const page = await fixture.owner.run(fixture.target.database, () =>
        readNativePage(historyParams(fixture, fixture.homeDir), fixture.readers),
      );
      expect(page.messages.map(readChatHistoryMessageId)).toEqual(expected);
    });
  },
);

it("does not count empty Claude thinking steps towards a page or send their signatures", async () => {
  await withPagingHistory("cli-empty-thinking", async (fixture) => {
    const step = (uuid: string, ...content: Record<string, unknown>[]) =>
      JSON.stringify({
        type: "assistant",
        uuid,
        timestamp: new Date(1000).toISOString(),
        message: { role: "assistant", content },
      });
    const rows = [
      native("older"),
      step("thought", { type: "thinking", thinking: "Check.", signature: "opaque" }),
      step(
        "empty",
        { type: "thinking", thinking: "", signature: "opaque" },
        { type: "redacted_thinking", data: "opaque" },
      ),
      native("answer", undefined, 2000),
    ];
    await fs.writeFile(fixture.filePath, rows.join("\n"));
    const { messages } = await fixture.owner.run(fixture.target.database, () =>
      readNativePage(historyParams(fixture, fixture.homeDir, 2), fixture.readers),
    );
    expect(messages.map(readChatHistoryMessageId)).toEqual(["thought", "empty", "answer"]);
    expect(JSON.stringify(messages)).not.toContain("opaque");
  });
});

it("pages past native interrupts without consuming an identical canonical human turn", async () => {
  await withPagingHistory("cli-interrupts", async (fixture) => {
    const { scope, entry, readers, filePath, homeDir } = fixture;
    const text = "[Request interrupted by user]";
    await fixture.setEvents([local("human", null, text, 2_000, "user")]);
    const userRow = (uuid: string, content: unknown, timestamp: number, promptSource?: string) =>
      JSON.stringify(
        claudeUser(content, {
          uuid,
          timestamp: new Date(timestamp).toISOString(),
          ...(promptSource ? { promptSource } : {}),
        }),
      );
    await fs.writeFile(
      filePath,
      [
        native("before", "Earlier reply", 1_000),
        userRow("interrupt", [{ type: "text", text }], 1_500),
        userRow("native-human", text, 2_001, "sdk"),
        native("after", "L".repeat(16_000), 3_000),
        userRow(
          "tool-interrupt",
          [{ type: "text", text: "[Request interrupted by user for tool use]" }],
          3_500,
        ),
        userRow("latest", text, 4_000),
      ].join("\n"),
    );
    await fixture.owner.run(fixture.target.database, async () => {
      const params = historyParams({ scope, entry }, homeDir, 2);
      await withCliReader(params, readers, async (cli) => {
        const latest = await readPreparedPage(params, cli);
        const older = await readPreparedPage({ ...params, offset: 2 }, cli);
        expect(latest.messages.map(readChatHistoryMessageId)).toEqual(["after", "latest"]);
        expect(older.messages).toMatchObject([
          { content: "Earlier reply", __openclaw: { id: "before" } },
          { content: text, __openclaw: { id: "human", externalId: "native-human" } },
        ]);
        expect([...older.messages, ...latest.messages].map(cli.sequence)).toEqual([1, 2, 3, 4]);
        expect(
          await cli.readers.readSessionMessagesByIdsAsync(scope, {
            messageIds: ["after", "human", "missing", "before"],
            options: { historyVisibility: {} },
            replyPreview: {},
          }),
        ).toMatchObject([
          { found: true, message: { content: `${"L".repeat(500)}\n...(truncated)...` } },
          { found: true, message: { content: text } },
          { found: false },
          { found: true, message: { content: "Earlier reply" } },
        ]);
        const raw = await cli.readers.readRecentSessionMessagesWithStatsAsync(scope, {
          maxMessages: 10,
        });
        expect(raw.totalMessages).toBe(4);
        expect(raw.messages.map(readChatHistoryMessageId)).toEqual([
          "before",
          "human",
          "after",
          "latest",
        ]);
      });
    });
  });
});

it("keeps unrelated local bodies out of the Claude index without losing shared turns", () => {
  using open = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase");
  const index = new CliSessionHistoryIndex();
  try {
    const database = expectDefined(open.mock.results[0]?.value, "temporary history database");
    const pages = () => Number(database.prepare("PRAGMA page_count").get()?.page_count);
    const initial = pages();
    const shared = { role: "assistant", content: "Shared answer", timestamp: 2 };
    index.appendImported(shared);
    index.appendImported({ role: "assistant", content: "Only in Claude", timestamp: 3 });
    index.appendLocal([
      { seq: 1, message: { role: "user", content: "x".repeat(512 * 1024), timestamp: 1 } },
      { seq: 2, message: shared },
    ]);
    index.finish();
    expect(index.rows(0, 3).map((row) => row.local_seq)).toEqual([1, 2, null]);
    expect(index.count).toBe(3);
    const pageSize = Number(database.prepare("PRAGMA page_size").get()?.page_size);
    expect((pages() - initial) * pageSize).toBeLessThan(128 * 1024);
  } finally {
    index.close();
  }
});

it("builds the CLI history index once per change to its own transcript, even for overlapping reads", async () => {
  await withPagingHistory("cli-rewrite-cost", async (fixture) => {
    const { scope, entry, readers } = fixture;
    await fs.writeFile(fixture.filePath, native("older", "Older reply", 1));
    const saved = await appendTranscriptMessage(scope, {
      eventId: "steer",
      message: { role: "user", content: "New input", timestamp: 1000 },
    });
    await waitForSessionTranscriptProjection(scope);
    const anchor = expectDefined(saved.anchor, "accepted user turn");
    const params = historyParams(fixture, fixture.homeDir);
    const readIds = (maxBytes?: number) =>
      withCliReader(params, readers, async (cli) => {
        const page = await cli.readers.readRecentSessionMessagesWithStatsAsync(scope, {
          maxMessages: 10,
          maxBytes,
        });
        return page.messages.map(readChatHistoryMessageId);
      });
    using builds = vi.spyOn(CliSessionHistoryIndex.prototype, "finish");
    await fixture.owner.run(fixture.target.database, async () => {
      const before = readers.readHistoryRevision();
      expect(await Promise.all([readIds(), readIds()])).toEqual([
        ["older", "steer"],
        ["older", "steer"],
      ]);
      expect(builds).toHaveBeenCalledTimes(1);

      const other = { ...scope, sessionId: "other", sessionKey: "agent:main:other" };
      await replaceSessionEntry(other, { sessionId: other.sessionId, updatedAt: entry.updatedAt });
      await appendTranscriptMessage(other, { message: { role: "assistant", content: "Other" } });
      await waitForSessionTranscriptProjection(other);
      expect(await readIds(1)).toEqual(["steer"]);
      expect(builds).toHaveBeenCalledTimes(1);

      await confirmPersistedSteerTargetRunId(
        { ...anchor, logicalTurnId: "steer", role: "user" },
        "active-run",
        {
          importedFrom: "claude-cli",
          cliSessionId: fixture.nativeId,
          externalId: "accepted-input",
        },
      );
      const after = readers.readHistoryRevision();
      expect(after.database).toBe(before.database);
      expect(after).toMatchObject({
        generation: before.generation,
        indexedSeq: before.indexedSeq,
        leafEventId: before.leafEventId,
      });
      expect(after.updatedAt).toBeGreaterThan(
        expectDefined(before.updatedAt, "initial transcript revision"),
      );
      builds.mockImplementationOnce(() => {
        throw new Error("interrupted build");
      });
      expect(await Promise.allSettled([readIds(), readIds()])).toEqual(
        expect.arrayContaining([
          { status: "rejected", reason: new Error("interrupted build") },
          { status: "fulfilled", value: ["older", "steer"] },
        ]),
      );
      expect(builds).toHaveBeenCalledTimes(3);
      expect(await readIds(1)).toEqual(["steer"]);
      expect(builds).toHaveBeenCalledTimes(3);

      builds.mockClear();
      for (let open = 0; open < 20; open++) {
        const chat = await historyFixture(fixture.state, fixture.nativeId, `chat-${open % 10}`);
        if (open < 10) {
          await chat.setEvents([local("reply", null, "Reply")]);
        }
        await withCliReader(historyParams(chat, fixture.homeDir), chat.readers, async () => {});
      }
      expect(builds).toHaveBeenCalledTimes(10);

      await fs.writeFile(fixture.filePath, native("updated", "Updated reply", 1));
      builds.mockImplementationOnce(() => {
        throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
      });
      expect(await readIds()).toEqual(["updated", "steer"]);
      expect(builds).toHaveBeenCalledTimes(12);
    });
  });
});

it("serves a captured history prefix while both transcripts append and observes the next revision", async () => {
  await withPagingHistory("cli-prefix", async (fixture) => {
    const { scope, entry, readers: base, filePath } = fixture;
    await fixture.setEvents(
      Array.from({ length: 70 }, (_, index) =>
        local(`local-${index + 1}`, index ? `local-${index}` : null, "Local", index + 1),
      ),
    );
    await fs.writeFile(filePath, native("external-prefix"));
    const resolveSource = claudeSource.resolveClaudeCliHistorySource;
    using capture = vi.spyOn(claudeSource, "resolveClaudeCliHistorySource");
    capture.mockImplementationOnce(async (params) => {
      const source = await resolveSource(params);
      await fs.appendFile(filePath, `\n${native("external-appended", undefined, 1000)}`);
      return source;
    });
    let localAppended = false;
    const readers = {
      ...base,
      async readSessionMessagesPageWithStatsAsync(
        ...args: Parameters<typeof base.readSessionMessagesPageWithStatsAsync>
      ) {
        const page = await base.readSessionMessagesPageWithStatsAsync(...args);
        if (!localAppended && args[1].captureReadWindow) {
          localAppended = true;
          await appendTranscriptMessage(scope, {
            eventId: "local-appended",
            message: { role: "assistant", content: "Local appended", timestamp: 1001 },
          });
        }
        return page;
      },
    };
    const params = historyParams({ scope, entry }, fixture.homeDir, 4);
    const read = () =>
      fixture.owner.run(fixture.target.database, () => readNativePage(params, readers));
    const first = await read();
    expect(first.messages.map(readChatHistoryMessageId)).toEqual([
      "local-67",
      "local-68",
      "local-69",
      "local-70",
    ]);
    expect(first.activeLeafEntryId).toBe("local-70");
    const next = await read();
    expect(next.messages.map(readChatHistoryMessageId)).toEqual([
      "local-69",
      "local-70",
      "external-appended",
      "local-appended",
    ]);
    expect(next.activeLeafEntryId).toBe("local-appended");
  });
});

it("applies native history eligibility to actual empty, message, and marker-only source pages", async () => {
  await withPagingHistory("cli-eligibility", async (fixture) => {
    const { scope, entry, readers } = fixture;
    const message = local("local", null, "Local answer");
    const marker = {
      type: "compaction",
      id: "compact",
      parentId: null,
      summary: "Compacted",
      tokensBefore: 100,
      firstKeptEntryId: null,
    };
    const cronInput = {
      ...message,
      message: {
        role: "user",
        content: "[cron:job-cli native CLI override] Run the bounded task.",
        provenance: {
          kind: "internal_system",
          sourceSessionKey: "agent:main:cron:job-cli:run:cli-eligibility",
          sourceTool: "cron",
          sourcePromptPrefix: "[cron:job-cli native CLI override]",
          jobId: "job-cli",
          runId: "cli-eligibility",
        },
      },
    };
    for (const cell of [
      { provider: "claude-cli", events: [message], imported: true },
      { provider: "anthropic", events: [message], imported: true },
      { provider: "openai", events: [message], imported: false },
      { provider: "openai", events: [cronInput], imported: false },
      { provider: "openai", events: [marker], imported: false },
      { provider: "openai", events: [], imported: true },
    ]) {
      await fixture.setEvents(cell.events);
      await fixture.owner.run(fixture.target.database, async () => {
        const cli = await prepareCliSessionHistoryReader(
          {
            ...historyParams({ scope, entry }, fixture.homeDir),
            provider: cell.provider,
          },
          readers,
        );
        try {
          expect(
            Boolean(cli),
            `${cell.provider} with ${cell.events[0]?.type ?? "empty"} history`,
          ).toBe(cell.imported);
          if (cli) {
            const page = await cli.readers.readRecentSessionMessagesWithStatsAsync(scope, {
              maxMessages: 10,
            });
            expect(page.messages).toContainEqual(
              expect.objectContaining({
                __openclaw: expect.objectContaining({ cliSessionId: fixture.nativeId }),
              }),
            );
          }
        } finally {
          cli?.dispose();
        }
      });
    }
  });
});

it("observes newly available reset archives and refuses changed archive bodies under older identities", async () => {
  await withPagingHistory("cli-archive", async (fixture) => {
    const { scope, entry, readers } = fixture;
    await fixture.setEvents([]);
    await fs.writeFile(fixture.filePath, native("native-only", "Native body", 1));
    const params = historyParams({ scope, entry }, fixture.homeDir);
    const read = () => readNativePage(params, readers);
    const archive = (id: string, content: string) =>
      [fixture.header, local(id, null, content, 0)]
        .map((event) => JSON.stringify(event))
        .join("\n") + "\n";
    await fixture.owner.run(fixture.target.database, async () => {
      const revision = readers.readHistoryRevision();
      expect((await read()).messages.map(readChatHistoryMessageId)).toEqual(["native-only"]);
      const legacyPath = path.join(fixture.state.sessionsDir(), `${scope.sessionId}.jsonl`);
      await fs.mkdir(path.dirname(legacyPath), { recursive: true });
      await fs.writeFile(legacyPath, archive("retained", "Retained body"));
      const archived = archiveSessionTranscriptPaths({
        paths: [legacyPath],
        reason: "reset",
      })[0];
      if (!archived) {
        throw new Error("Expected reset archive fixture");
      }
      expect(readers.readHistoryRevision()).toMatchObject({
        generation: revision.generation,
        indexedSeq: revision.indexedSeq,
      });
      expect((await read()).messages.map(readChatHistoryMessageId)).toEqual([
        "retained",
        "native-only",
      ]);

      await withCliReader(params, readers, async (cli) => {
        const replacement = `${archived.archivedPath}.replacement`;
        await fs.writeFile(replacement, archive("replacement", "Replacement body"));
        await fs.rename(replacement, archived.archivedPath);
        await expect(readPreparedPage(params, cli)).rejects.toMatchObject({
          name: "SessionTranscriptProjectionUnavailableError",
          reason: "window-changed",
        });
      });
      const refreshed = await read();
      expect(refreshed.messages).toMatchObject([
        { content: "Replacement body", __openclaw: { id: "replacement" } },
        { __openclaw: { id: "native-only" } },
      ]);
    });
  });
});

it("pages merged incognito CLI history without allocating SQLite", async () => {
  await withClaudeProjectsDir(async ({ homeDir, sessionId: nativeId, filePath }) => {
    const scope = {
      agentId: "main",
      sessionId: "cli-memory",
      sessionKey: "agent:main:incognito:cli-memory",
      storePath: path.join(homeDir, "sessions.json"),
    };
    const media = [{ kind: "image", contentType: "image/png", path: "/media/inbound/test.png" }];
    const nativePhoto = `Photo\n\n${formatCliImageTurnContext(hashCliImageTurnEntryId("photo"))}\n\n@/tmp/openclaw/openclaw-cli-images/${"a".repeat(64)}.png`;
    const turns = [
      ["first", "native-first", "user", "repeat", "repeat"],
      ["edited", "known", "assistant", "locally edited", "original answer"],
      ["second", "native-second", "user", "repeat", "repeat"],
      ["photo", "native-photo", "user", "Photo", nativePhoto],
    ] as const;
    const memoryMessages = turns.map(([id, externalId, role, content], index) => ({
      role,
      content,
      timestamp: (index + 1) * 1000,
      __openclaw: {
        id,
        seq: index + 1,
        ...(id === "edited" ? cliMeta(externalId, nativeId) : {}),
        ...(id === "photo" ? { media } : {}),
      },
    }));
    await fs.writeFile(
      filePath,
      [
        ...turns.map(([, externalId, role, , content], index) =>
          native(externalId, content, (index + 1) * 1000 + 1, role),
        ),
        native("native-only", "Native only", 5000),
      ].join("\n"),
    );
    const unusedReader = async (): Promise<never> => {
      throw new Error("Unexpected canonical lookup");
    };
    const readers: CliHistoryReaders = {
      readSessionMessagesPageWithStatsAsync: async (_scope, options) => ({
        messages: memoryMessages
          .filter(
            (message) => readChatHistoryMessageSeq(message)! < (options.beforeSeq ?? Infinity),
          )
          .slice(-options.maxMessages),
        totalMessages: memoryMessages.length,
        transcriptSource: "active",
        displaySource: "memory",
        activeLeafEntryId: "photo",
      }),
      readRecentSessionMessagesWithStatsAsync: unusedReader,
      readSessionMessagesAroundIdWithStatsAsync: unusedReader,
      readSessionMessageByIdAsync: unusedReader,
      readSessionMessagesByIdsAsync: unusedReader,
    };
    const open = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation(() => {
      throw new Error("Incognito history must not allocate SQLite");
    });
    const entry = {
      sessionId: scope.sessionId,
      updatedAt: 1,
      incognito: true,
      cliSessionBindings: { "claude-cli": { sessionId: nativeId } },
    };
    try {
      await withCliReader(historyParams({ scope, entry }, homeDir, 3), readers, async (cli) => {
        const read = (offset: number) =>
          cli.readers.readSessionMessagesPageWithStatsAsync(scope, { offset, maxMessages: 3 });
        const latest = await read(0);
        expect(latest.totalMessages).toBe(5);
        expect(latest.messages).toMatchObject([
          { content: "repeat", __openclaw: { id: "second", externalId: "native-second" } },
          {
            content: "Photo",
            __openclaw: {
              id: "photo",
              externalId: "native-photo",
              media,
            },
          },
          { content: "Native only", __openclaw: { id: "native-only" } },
        ]);
        const older = await read(3);
        expect(older.messages).toMatchObject([
          { content: "repeat", __openclaw: { id: "first", externalId: "native-first" } },
          { content: "locally edited", __openclaw: { id: "edited", externalId: "known" } },
        ]);
        expect([...older.messages, ...latest.messages].map(cli.sequence)).toEqual([1, 2, 3, 4, 5]);
        expect(open).not.toHaveBeenCalled();
      });
    } finally {
      open.mockRestore();
    }
  });
});
