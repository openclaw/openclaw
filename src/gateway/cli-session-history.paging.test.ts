import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  formatCliImageTurnContext,
  hashCliImageTurnEntryId,
} from "../agents/cli-image-turn-correlation.js";
import {
  createClaudeParser,
  finishCliFrames,
  claudeMessageStart,
  claudeTextDelta,
} from "../agents/cli-output.test-helpers.js";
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

async function verifyMainWrittenLegacy() {
  await withPagingHistory("cli-legacy", async (fixture) => {
    const raw = String.raw`{"role":"assistant","openclawDelivery":{"mediaUrls":[]},"content":[{"type":"text","text":"Status.\n\n**Ready.**"}],"api":"openclaw-transcript","provider":"openclaw","model":"delivery-mirror","usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1798753735019,"idempotencyKey":"delivered","__openclaw":{"runId":"legacy-run","importedFrom":"claude-cli","cliSessionId":"${fixture.nativeId}","externalId":"ready"}}`;
    const message = expectDefined(asOptionalRecord(JSON.parse(raw)), "main-written mirror");
    const mirror = { type: "message", id: "mirror", parentId: null, message };
    const read = () =>
      fixture.owner.run(fixture.target.database, () =>
        readNativePage(historyParams(fixture, fixture.homeDir), fixture.readers),
      );
    await fixture.setEvents([mirror]);
    await fs.writeFile(
      fixture.filePath,
      [native("status", "Status.", 1000), native("ready", "Ready.", 2000)].join("\n"),
    );
    for (let i = 0; i < 2; i++) {
      const page = await read();
      expect(page.messages.map(readChatHistoryMessageId)).toEqual(["status", "ready", "mirror"]);
      const originalText = ["Status.", "Ready.", "Status.\n\n**Ready.**"];
      expect(page.messages.map(extractAssistantTranscriptSourceText)).toEqual(originalText);
    }
    await fs.appendFile(fixture.filePath, "\n" + native("separate", "Separate.", 2001));
    const receiptMeta = cliMeta("new-receipt", fixture.nativeId);
    const meta = {
      ...receiptMeta,
      runId: "new-run",
      cliToolUseId: "new-send",
      cliAssistantId: "new-call",
    };
    const second = local("new-mirror", "mirror", "Ready.", 2001);
    const delivery = { ...message, ...second.message, idempotencyKey: second.id, __openclaw: meta };
    await fixture.setEvents([mirror, { ...second, message: delivery }]);
    const page = await read();
    const expected = ["Status.", "Ready.", "Separate.", "Status.\n\n**Ready.**", "Ready."];
    expect(page.messages.map(extractAssistantTranscriptSourceText)).toEqual(expected);
    expect(await loadTranscriptEvents(fixture.scope)).toContainEqual(
      expect.objectContaining({ message }),
    );
  });
}

function restartParams(fixture: HistoryFixture & NativeFixture, missing: boolean) {
  const binding = { sessionId: fixture.sessionId, resumeCheckpointId: "prior" };
  return {
    ...fixture.scope,
    provider: "claude-cli",
    runId: "captured",
    cliSessionBinding: missing ? binding : undefined,
    sessionFile: fixture.target.transcript.sessionFile,
    config: {},
    workspaceDir: fixture.homeDir,
    prompt: "hi",
    timeoutMs: 1000,
    persistAssistantTranscript: true,
  };
}

const note = "msg_a94706678b5c4f3897b418b3fcf1676a";
const textBlock = (text: string) => ({ type: "text", text });
function captured(uuid: string, id: string, ...content: Record<string, unknown>[]) {
  return { type: "assistant", uuid, message: { role: "assistant", id, content } };
}
const mixed = captured(
  "record",
  "response",
  textBlock("Checking."),
  { type: "tool_use", id: "read-1", name: "Read", input: {} },
  textBlock("Ready."),
);
function capturedFrames(lines: string) {
  return lines
    .trim()
    .split("\n")
    .map((line): ReturnType<typeof captured> => JSON.parse(line));
}
const haikuRead = "toolu_01EuHvyRPA6HeBXorjGAeXdx";
const numbered = "1. The note contains ...\n2. Two\n3. Three\n4. Four\n5. Five";
const capturedInterleavings = {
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

it("reuses missing native history until a source appears", async () => {
  await withPagingHistory("no-log", async (fixture) => {
    await fs.unlink(fixture.filePath);
    await fixture.setEvents([local("one", null, "Saved.")]);
    const params = historyParams(fixture, fixture.homeDir);
    using pages = vi.spyOn(fixture.readers, "readSessionMessagesPageWithStatsAsync");
    await fixture.owner.run(fixture.target.database, async () => {
      for (let i = 0; i < 2; i++) {
        expect(await prepareCliSessionHistoryReader(params, fixture.readers)).toBeUndefined();
      }
      expect(pages).toHaveBeenCalledOnce();
      await fs.writeFile(fixture.filePath, native("new", "New."));
      expect((await readNativePage(params, fixture.readers)).messages).toHaveLength(2);
    });
  });
});

it.each([
  "live Haiku",
  "ToolSearch then Read before a delta-only reply on forced restart",
  "hidden thinking parent after Read",
  "progress then Read then hidden thinking parent",
  "progress pairs the Read result",
  "progress attaches one activity per tool",
  "native Read between text blocks",
  "later repeated progress receipt",
  "progress then new CLI session",
  "reopen before resume writes anything",
  "delivery only",
  "missing native file",
  "small page after restart",
  "progress then same CLI session",
  "main-written legacy",
  "unflushed restart turn",
] as const)("preserves the captured interleaving: %s", async (mode) => {
  if (mode === "main-written legacy") {
    await verifyMainWrittenLegacy();
    return;
  }
  await withPagingHistory("captured-restart", async (fixture) => {
    const missing = mode === "unflushed restart turn";
    const combined = mode === "native Read between text blocks";
    const sent = mode === "progress then Read then hidden thinking parent";
    const hidden = sent || mode === "hidden thinking parent after Read";
    const sendId = sent ? "toolu_01EaffMXs1u82Y3RnrkkH7N7" : "toolu_send_fixture";
    const delivery = sent ? "Progress: starting the file check." : "Ready.";
    const twoTools =
      hidden || mode === "ToolSearch then Read before a delta-only reply on forced restart";
    const paired = mode === "progress pairs the Read result";
    const parallel = paired || mode === "progress attaches one activity per tool";
    const loopback = !twoTools && !combined && mode !== "live Haiku";
    const resumed = mode === "progress then same CLI session";
    const only = mode === "delivery only";
    const noFile = mode === "missing native file";
    const small = mode === "small page after restart";
    const beforeResume =
      parallel || only || noFile || small || mode === "reopen before resume writes anything";
    const recovered = mode === "progress then new CLI session" || resumed;
    const { haiku, loopback: progress, twoTools: tools } = capturedInterleavings;
    const plain = twoTools ? tools : combined ? [mixed] : loopback ? progress : haiku;
    const report = { ...progress[5]!, parentUuid: tools[6]!.uuid };
    const calls = [progress[4]!, tools[6]!, report, tools[7]!];
    const source = sent
      ? capturedInterleavings.progressRun
      : parallel
        ? [...tools.slice(0, 5), ...calls]
        : plain;
    const input = only ? source.slice(-3, -1) : missing ? source.slice(-3) : source;
    const session_id = fixture.nativeId;
    const frames = input.map((frame, i) =>
      Object.assign({ session_id, timestamp: new Date(i + 1000).toISOString() }, frame),
    );
    const messageId = sent ? "msg_011CiaxKqwsyf8NeQH8Pa1j1" : "msg_011CiawjJfVrJw2dMYWtubk7";
    const thought = captured(sent ? "13139d5a" : "099ce72b", messageId, {
      type: "thinking",
      thinking: "",
    });
    const parent = { ...thought, parentUuid: "read-result", isMeta: true, session_id };
    if (hidden) {
      frames.push({ ...parent, timestamp: new Date(1009).toISOString() });
    }
    const flushed = frames.filter((frame) => frame.uuid !== "e57f7319-f21d-4dad-ac36-ef916f5be910");
    const log = missing
      ? native("prior", "Earlier.", 1)
      : flushed.map((frame) => JSON.stringify(frame)).join("\n");
    await fs.writeFile(fixture.filePath, log);
    const runParams = restartParams(fixture, missing);
    const idempotencyKey = "captured-delivery";
    if (sent || loopback) {
      const { scope } = fixture;
      const target = { ...scope, expectedSessionId: scope.sessionId, runId: runParams.runId };
      const send = { ...target, idempotencyKey, text: delivery };
      const saved = await appendAssistantMessageToSessionTranscript(send);
      expect(saved.ok).toBe(true);
    }
    const replies = collectCliNativeReplies(runParams, "fixture");
    const parser = createClaudeParser(replies.callbacks);
    const prefix = missing
      ? [{ type: "init", session_id }, claudeMessageStart(note), claudeTextDelta("Checking.", 0)]
      : [];
    const start = claudeMessageStart(hidden ? messageId : "partial");
    const suffix = twoTools || parallel ? [start, claudeTextDelta(numbered, hidden ? 1 : 0)] : [];
    finishCliFrames(parser, ...prefix, ...frames, ...suffix);
    const tail = resumed ? ["Second.", "Third.", "Fourth."] : [];
    if (resumed) {
      const next = captured("next-record", "tail-response", ...tail.slice(0, 2).map(textBlock));
      finishCliFrames(parser, next, captured("last-record", "end-response", textBlock("Fourth.")));
    }
    const output = expectDefined(parser.getOutput(), "captured interruption");
    if (sent || loopback) {
      const receipt = sent ? "sent" : "90ff4d01-d521-46ad-a9d6-1c3f1695d9a2";
      if (!sent && !recovered && !beforeResume) {
        output.sourceReplyCheckpoint = { mirrorKey: "captured-delivery", resultId: receipt };
        const read = output.restartBlocks?.find(
          (block) => block.kind === "tool" && block.toolUseId === "toolu_read_fixture",
        );
        if (read?.kind === "tool") {
          read.resultId = receipt;
        }
      }
      const nativeIdentity = {
        cliSessionId: fixture.nativeId,
        cliToolUseId: sendId,
        cliAssistantId: sent ? "send" : "fb238318-5bcb-48c7-a8f4-750f1e90b621",
        externalId: receipt,
      };
      output.deliveryCheckpoints = [{ sourceReplyCheckpointKey: idempotencyKey, nativeIdentity }];
    }
    const rows = resolveCliRestartRows(output, replies.replies);
    if (hidden) {
      const parents = rows
        .filter((r) => r.text)
        .map((r) => [r.restartPosition, r.restartPreviousId]);
      expect(parents).toEqual(
        sent
          ? [
              [0, "a9a170ae"],
              [4, "13139d5a"],
            ]
          : [
              [0, "5ef96e56"],
              [3, "099ce72b"],
            ],
      );
    }
    const sends = rows
      .filter((r) => r.sourceReplyCheckpointKey)
      .map((r) => r.nativeIdentity?.cliToolUseId);
    expect(sends).toEqual(sent || loopback ? [sendId] : []);
    for (const row of rows) {
      const write = { runParams, modelId: "fixture", ...row };
      if (only) {
        await persistCliAssistantTranscript({ ...write, stopReason: "toolUse" });
      }
      await persistCliAssistantTranscript({ ...write, stopReason: "aborted" });
    }
    const tokens = (messages: unknown[]) =>
      messages.map(asOptionalRecord).flatMap((row) => {
        if (row?.role !== "assistant") {
          return [];
        }
        if (!Array.isArray(row.content)) {
          return [row.content];
        }
        return row.content
          .map(asOptionalRecord)
          .flatMap((b) => (b?.type === "toolcall" ? [b.id] : b?.type === "text" ? [b.text] : []));
      });
    if (resumed || missing) {
      const user = native("later-user", "Continue", 1500, "user");
      const reply = native("later-reply", "Resume complete.", 2000);
      await fs.appendFile(fixture.filePath, ["", user, reply].join("\n"));
    } else if (beforeResume || twoTools) {
      setRuntimeConfigSnapshot({});
      if (noFile) {
        await fs.unlink(fixture.filePath);
      }
      if (small) {
        await appendTranscriptMessage(fixture.scope, {
          message: { role: "user", content: "Continue", timestamp: Date.now() },
        });
      }
      await waitForSessionTranscriptProjection(fixture.scope);
      const { sessionId, storePath } = fixture.scope;
      const pageParams = historyParams(fixture, fixture.homeDir);
      const params = { ...pageParams, sessionId, storePath, entry: { sessionId, updatedAt: 1 } };
      const read = (max: number) =>
        readSessionHistoryPageInWorker({ kind: "rpc", params: { ...params, max } });
      const first = await read(small ? 1 : 20);
      if (parallel || twoTools) {
        const readId = sent ? "toolu_01KCSYLZFxqSnrQ4t9WZt6Hz" : "toolu_011DvF8GpUgqGd47qbHRgTVo";
        const search = sent ? "toolu_01EdWiQeakig7ezwgGTi2wdS" : "toolu_015V4sVobghh8xLQp7BvHuNU";
        const ids = [search, ...(sent || parallel ? [sendId] : []), readId];
        const users = first.messages.filter((row) => asOptionalRecord(row)?.role === "user");
        expect(users.map(readChatHistoryMessageId)).toEqual(["78d8b4db"]);
        const readUuid = sent ? "d1d4cddc" : "b7f09d0a";
        const readRow = first.messages.find((row) => readChatHistoryMessageId(row) === readUuid);
        const result = { type: "tool_result", tool_use_id: readId };
        expect(readRow).toMatchObject({ content: [{ id: readId }, result] });
        const activity = first.activity?.flatMap((a) => a.items.map((item) => item.toolCallId));
        expect(activity).toEqual(ids);
        const middle = sent
          ? [search, sendId, delivery, readId]
          : [...ids, ...(parallel ? [delivery] : [])];
        const expected = ["Checking the file.", ...middle, numbered];
        expect(tokens(first.messages)).toEqual(expected);
        if (hidden) {
          const rowIds = first.messages.map(
            (row) =>
              asOptionalRecord(asOptionalRecord(row)?.["__openclaw"])?.cliStreamPosition ??
              readChatHistoryMessageId(row),
          );
          const progressIds = ["78d8b4db", "a9a170ae", 0, "search", "plan", "send", 2, readUuid, 4];
          const plainIds = ["78d8b4db", "5ef96e56", 0, "14516918", "f5bbb00e", readUuid, 3];
          expect(rowIds).toEqual(sent ? progressIds : plainIds);
          const resume = native("next", "Resumed.", 2000);
          await fs.appendFile(fixture.filePath, "\n" + resume);
          expect(tokens((await read(20)).messages)).toEqual([...expected, "Resumed."]);
          using debug = vi.spyOn(sessionLog, "debug");
          await fs.writeFile(fixture.filePath, log.slice(0, log.lastIndexOf("\n") + 1) + resume);
          const fallback = ["Checking the file.", ...middle, "Resumed.", numbered];
          expect(tokens((await read(20)).messages)).toEqual(fallback);
          const localRead = () => readNativePage(pageParams, fixture.readers);
          await fixture.owner.run(fixture.target.database, localRead);
          const label = "CLI restart history: unresolved parents";
          expect(debug).toHaveBeenCalledWith(label, { unresolvedParents: 1 });
        }
        return;
      }
      if (small) {
        expect(first.pagination?.totalMessages).toBe((await read(20)).pagination?.totalMessages);
        return;
      }
      if (noFile) {
        expect(
          first.messages.map((row) => extractAssistantTranscriptSourceText(row)).filter(Boolean),
        ).toEqual(["Checking.", "Ready.", "Ready.", "Working."]);
        return;
      }
      expect(
        first.activity?.flatMap((a) => a.items).map((item) => item.toolCallId) ?? [],
      ).toContain(only ? "toolu_send_fixture" : "toolu_read_fixture");
      expect(first.messages.map(readChatHistoryMessageId)).toContain(
        only ? "fb238318-5bcb-48c7-a8f4-750f1e90b621" : "df52f975-a7a5-4c8d-b2af-65b46f38c648",
      );
      return;
    } else if (recovered) {
      fixture.entry.cliSessionBindings["claude-cli"].sessionId = "recovered-cli";
      await replaceSessionEntry(fixture.scope, fixture.entry);
      const recoveredFile = path.join(path.dirname(fixture.filePath), "recovered-cli.jsonl");
      const last = native("5a683893-e2c3-4b47-8747-bb35e8ccd279", "Resume complete.", 2000);
      await fs.writeFile(recoveredFile, last);
    }
    await waitForSessionTranscriptProjection(fixture.scope);
    const readId = combined ? "read-1" : loopback ? "toolu_read_fixture" : haikuRead;
    const expected = combined
      ? ["Checking.", readId, "Ready."]
      : missing
        ? ["Earlier.", "Checking.", "Ready.", "Working.", "Resume complete."]
        : loopback
          ? ["Checking.", readId, "Ready.", "toolu_send_fixture", "Ready.", "Working.", ...tail]
          : ["Checking the file.", readId, "It has two lines."];
    if (recovered) {
      expected.push("Resume complete.");
    }
    for (let read = 0; read < 2; read++) {
      await fixture.owner.run(fixture.target.database, () =>
        withCliReader(historyParams(fixture, fixture.homeDir, 30), fixture.readers, async (cli) => {
          const getPage = (offset: number) =>
            cli.readers.readSessionMessagesPageWithStatsAsync(fixture.scope, {
              offset,
              maxMessages: 30,
              maxBytes: 65536,
            });
          const raw = await getPage(0);
          expect(tokens(raw.messages)).toEqual(expected);
          const cut = raw.messages.length - 2;
          const head = await getPage(2);
          expect(head.messages.map(cli.sequence)).toEqual(
            Array.from({ length: cut }, (_, i) => i + 1),
          );
          const page = await readPreparedPage(historyParams(fixture, fixture.homeDir, 30), cli);
          const shown = expected.filter((item) => item !== readId && item !== "toolu_send_fixture");
          if (resumed || missing) {
            shown.splice(-1, 0, "Continue");
          }
          expect(
            page.messages.map((row) => extractAssistantTranscriptSourceText(row)).filter(Boolean),
          ).toEqual(shown);
          if (missing) {
            expect(page.activity ?? []).toEqual([]);
            return;
          }
          if (combined) {
            expect(raw.messages).toMatchObject([
              { content: [{ text: "Checking." }, { id: readId, name: "Read" }] },
              { content: [{ text: "Ready." }] },
            ]);
            expect(page.messages[1]).toMatchObject({ content: [{ id: readId, name: "Read" }] });
          }
          const activity =
            page.activity
              ?.flatMap((entry) => entry.items)
              .filter((item) => item.toolCallId === readId) ?? [];
          expect(activity).toMatchObject([
            combined
              ? { toolCallId: readId, name: "Read", unpairedCall: true }
              : { toolCallId: readId, phase: "end", status: "completed" },
          ]);
        }),
      );
    }
  });
});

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
        native("after", "Later reply", 3_000),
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
