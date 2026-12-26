import path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  setRuntimeConfigSnapshot,
  clearRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  findTranscriptEvent,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { buildPersistedUserTurnMessage } from "../../sessions/user-turn-transcript.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { latestRunCacheHitRate } from "../../shared/prompt-cache-hit-rate.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { loadCliSessionPromptContext } from "../cli-runner/session-history.js";
import { sessionManagerReleaseTranscript } from "../sessions/session-manager-core.js";
import { SessionManager } from "../sessions/session-manager.js";
import { persistAcpTurnTranscript, persistCliTurnTranscript } from "./transcript-persistence.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-coordination-fallback-");

async function createSession(body = "Write the report", subagent = false) {
  const cwd = sessionDirs.make();
  const sessionId = "test-session";
  const sessionEntry = { sessionId, updatedAt: Date.now() };
  const common = {
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${subagent ? "subagent:" : ""}${sessionId}`,
    storePath: path.join(cwd, "openclaw-agent.sqlite"),
    body,
    sessionEntry,
    sessionAgentId: "main",
    sessionCwd: cwd,
    config: {},
  };
  await upsertSessionEntryCore(common, sessionEntry);
  return { ...common, sessionStore: { [common.sessionKey]: sessionEntry } };
}

function assistantMessage(text: string) {
  return { role: "assistant", content: [{ type: "text", text }] };
}

type TranscriptContext = Omit<Parameters<typeof persistCliTurnTranscript>[0], "result">;

function persist(runtime: string, common: TranscriptContext, finalText: string, hidden = false) {
  return runtime === "CLI"
    ? persistCliTurnTranscript({
        ...common,
        result: { payloads: [{ text: finalText }], meta: { durationMs: 0 } },
        skipUserTurn: hidden,
      })
    : persistAcpTurnTranscript({
        ...common,
        finalText,
        terminalOutcome: { reason: "completed", status: "ok" },
        prepareAssistantTranscriptMessage: hidden
          ? (message) => ({ ...message, display: true })
          : undefined,
      });
}

it.each([
  { runtime: "CLI", sourceTool: "sessions_send" },
  { runtime: "ACP", sourceTool: "sessions_send" },
  { runtime: "CLI", sourceTool: "subagent_settle", privateCompletion: true as const },
  { runtime: "ACP", sourceTool: "subagent_settle", privateCompletion: true as const },
])("hides $runtime $sourceTool fallback", async ({ runtime, sourceTool, privateCompletion }) => {
  const common = {
    ...(await createSession("Review the worker result")),
    privateCompletion,
    inputProvenance: {
      kind: "inter_session" as const,
      sourceTool,
      sourceRole: "subagent" as const,
    },
  };
  await persist(runtime, common, "Report received", true);
  const session = SessionManager.open(common);
  const messages = session
    .getEntries()
    .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
  expect(messages).toHaveLength(runtime === "CLI" ? 1 : 2);
  expect(messages.at(-1)).toMatchObject(assistantMessage("Report received"));
  expect(messages.every((message) => Reflect.get(message, "display") === false)).toBe(true);
  expect(session.buildSessionContext().messages).toHaveLength(
    messages.length - (privateCompletion ? 1 : 0),
  );
});

it.each([
  { name: "unmeasured", fields: {}, rate: null },
  { name: "measured miss", fields: { cacheRead: 0 }, rate: 0 },
  {
    name: "unavailable placeholder",
    fields: { cacheRead: 0, cacheTelemetry: { state: "unavailable" as const } },
    rate: null,
  },
  { name: "hit", fields: { cacheRead: 30 }, rate: 0.75 },
  { name: "terminal only", fields: { cacheRead: 30 }, rate: 0.75 },
])("retains $name cache usage in CLI fallback", async ({ name, fields, rate }) => {
  const common = await createSession();
  const lastCallUsage = { input: 10, output: 2, ...fields };
  await persistCliTurnTranscript({
    ...common,
    result: {
      payloads: [{ text: "done" }],
      meta: {
        durationMs: 2,
        agentMeta: {
          sessionId: common.sessionId,
          provider: "fixture",
          model: "fixture",
          lastCallUsage: name === "terminal only" ? undefined : lastCallUsage,
          diagnosticUsage: lastCallUsage,
        },
      },
    },
  });
  const rows = SessionManager.open(common).buildSessionContext().messages;
  expect(rows.at(-1)).toMatchObject({ usage: { input: 10, output: 2 } });
  expect(latestRunCacheHitRate(rows)).toBe(rate);
});

it.each(["CLI", "ACP"] as const)("recovers full %s answer after a later turn", async (runtime) => {
  const runId = `run-${runtime.toLowerCase()}-final`;
  const common = await createSession(undefined, true);
  const finalText = `${"line of the child report\n".repeat(400)}END-MARKER`;
  for (const turn of [
    { runId, finalText },
    { runId: `${runId}-later`, finalText: "A different turn's answer" },
  ]) {
    await persist(runtime, { ...common, runId: turn.runId }, turn.finalText);
  }
  const found = await findTranscriptEvent(common, { kind: "visible-final", runId });
  expect(found?.event).toMatchObject({
    message: { ...assistantMessage(finalText), __openclaw: { runId } },
  });
});

it.each(["CLI fallback", "ACP fallback"] as const)(
  "retains canonical audio and rich model context through %s persistence and fresh replay",
  async (runtime) => {
    const canonical = "Transcript:\nCompare the notes\n\nKeep this caption";
    const rich =
      "[Audio]\nTranscript:\nCompare the notes\n\nQuoted reference budget is 42\n\n[Image]\nDescription:\nA lighthouse";
    const media = [
      { path: "/tmp/current.ogg", contentType: "audio/ogg", transcribed: true },
      {
        path: "/tmp/quoted.ogg",
        contentType: "audio/ogg",
        transcribed: true,
        source: "quote" as const,
      },
      { path: "/tmp/photo.png", contentType: "image/png" },
    ];
    const common = { ...(await createSession(rich)), transcriptBody: canonical };
    const input = { text: canonical, media, idempotencyKey: "audio-input", timestamp: 17 };
    setRuntimeConfigSnapshot({});
    try {
      if (runtime === "CLI fallback") {
        await persistCliTurnTranscript({
          ...common,
          userMessage: buildPersistedUserTurnMessage(input),
          result: { payloads: [{ text: "done" }], meta: { durationMs: 0 } },
        });
      } else {
        await persistAcpTurnTranscript({
          ...common,
          userInput: input,
          finalText: "done",
          terminalOutcome: { reason: "completed", status: "ok" },
        });
      }
      const first = await SessionManager.openAsync(common);
      first[sessionManagerReleaseTranscript]();
      const reopened = await SessionManager.openAsync(common);
      try {
        const users = reopened
          .buildSessionContext()
          .messages.filter((message) => message.role === "user");
        expect(users).toHaveLength(1);
        expect(users[0]).toMatchObject({
          content: canonical,
          __openclaw: {
            media: media.map(({ source: _source, ...fact }) => fact),
            modelPromptProjection: { version: 1, text: rich },
          },
        });
      } finally {
        reopened[sessionManagerReleaseTranscript]();
      }
      const replay = await loadCliSessionPromptContext({
        sessionTarget: common,
        allowRawTranscriptReseed: true,
        rawTranscriptReseedReason: "missing-transcript",
      });
      expect(replay.reseedMessages.filter((message) => message.role === "user")).toMatchObject([
        { content: rich },
      ]);
    } finally {
      clearRuntimeConfigSnapshot();
    }
  },
);

it("records the tokens an ACP backend reported for the turn on the assistant row", async () => {
  const common = await createSession("Refactor the parser");
  await persistAcpTurnTranscript({
    ...common,
    runId: "run-acp-usage",
    finalText: "Done",
    terminalOutcome: { reason: "completed", status: "ok" },
    turnUsage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 400, cachedWriteTokens: 8 },
  });
  const message = SessionManager.open(common).buildSessionContext().messages.at(-1);
  expect(message).toMatchObject({
    ...assistantMessage("Done"),
    provider: "openclaw",
    model: "acp-runtime",
    usage: { input: 120, output: 30, cacheRead: 400, cacheWrite: 8, totalTokens: 558 },
  });
});

it("trusts the backend's own total over the sum of its parts", async () => {
  const common = await createSession("Plan the migration");
  await persistAcpTurnTranscript({
    ...common,
    runId: "run-acp-usage-total",
    finalText: "Planned",
    terminalOutcome: { reason: "completed", status: "ok" },
    turnUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 90 },
  });
  const message = SessionManager.open(common).buildSessionContext().messages.at(-1);
  expect(message).toMatchObject({ usage: { input: 10, output: 5, totalTokens: 90 } });
});

it("keeps an empty usage record when the backend reported none", async () => {
  const common = await createSession("Check the lockfile");
  await persistAcpTurnTranscript({
    ...common,
    runId: "run-acp-no-usage",
    finalText: "Checked",
    terminalOutcome: { reason: "completed", status: "ok" },
  });
  const message = SessionManager.open(common).buildSessionContext().messages.at(-1);
  expect(message).toMatchObject({ usage: { input: 0, output: 0, totalTokens: 0 } });
});

async function readSnapshot(common: Awaited<ReturnType<typeof createSession>>) {
  return await readSessionEntryReadOnlyInWorker({
    agentId: common.agentId,
    sessionKey: common.sessionKey,
    storePath: common.storePath,
  });
}

it("publishes the ACP turn's tokens to the session entry that session lists read", async () => {
  const common = await createSession("Refactor the parser");
  const before = await readSnapshot(common);
  await persistAcpTurnTranscript({
    ...common,
    runId: "run-acp-snapshot",
    assistantIdempotencyKey: "run-acp-snapshot",
    finalText: "Done",
    terminalOutcome: { reason: "completed", status: "ok" },
    turnUsage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 400, cachedWriteTokens: 8 },
  });
  const after = await readSnapshot(common);
  expect(after).toMatchObject({
    inputTokens: 120,
    outputTokens: 30,
    cacheRead: 400,
    cacheWrite: 8,
  });
  // Only usage moves: the child's model, context size and run state stay as they were.
  expect(after?.model).toBe(before?.model);
  expect(after?.contextTokens).toBe(before?.contextTokens);
  expect(after?.totalTokens).toBe(before?.totalTokens);
  expect(after?.abortedLastRun).toBe(before?.abortedLastRun);
});

it("leaves the session entry's usage alone when the backend reported none", async () => {
  const common = await createSession("Check the lockfile");
  await persistAcpTurnTranscript({
    ...common,
    runId: "run-acp-snapshot-none",
    assistantIdempotencyKey: "run-acp-snapshot-none",
    finalText: "Checked",
    terminalOutcome: { reason: "completed", status: "ok" },
  });
  const after = await readSnapshot(common);
  expect(after?.inputTokens).toBeUndefined();
  expect(after?.outputTokens).toBeUndefined();
});

it("does not let a retried turn overwrite the session entry's usage", async () => {
  const common = await createSession("Plan the migration");
  const turn = {
    ...common,
    runId: "run-acp-snapshot-retry",
    assistantIdempotencyKey: "run-acp-snapshot-retry",
    finalText: "Planned",
    terminalOutcome: { reason: "completed", status: "ok" } as const,
  };
  await persistAcpTurnTranscript({ ...turn, turnUsage: { inputTokens: 10, outputTokens: 5 } });
  await persistAcpTurnTranscript({ ...turn, turnUsage: { inputTokens: 999, outputTokens: 999 } });
  expect(await readSnapshot(common)).toMatchObject({ inputTokens: 10, outputTokens: 5 });
});

it.each([
  { name: "omitted", reported: {}, cacheRead: undefined, telemetry: { state: "unavailable" } },
  {
    name: "an explicit zero",
    reported: { cachedReadTokens: 0 },
    cacheRead: 0,
    telemetry: undefined,
  },
])(
  "tells a cache read that was $name apart in the transcript and the session entry",
  async ({ reported, cacheRead, telemetry }) => {
    const common = await createSession("Summarize the changelog");
    await persistAcpTurnTranscript({
      ...common,
      runId: "run-acp-cache",
      assistantIdempotencyKey: "run-acp-cache",
      finalText: "Summarized",
      terminalOutcome: { reason: "completed", status: "ok" },
      turnUsage: { inputTokens: 120, outputTokens: 30, ...reported },
    });
    const message = SessionManager.open(common).buildSessionContext().messages.at(-1);
    expect((message as { usage: { cacheTelemetry?: unknown } }).usage.cacheTelemetry).toEqual(
      telemetry,
    );
    const entry = await readSnapshot(common);
    expect(entry).toMatchObject({ inputTokens: 120, outputTokens: 30 });
    expect(entry?.cacheRead).toBe(cacheRead);
  },
);

it("replaces the previous turn's counters when a later turn measured zero", async () => {
  const common = await createSession("Ping the worker");
  const persistTurn = (runId: string, inputTokens: number, outputTokens: number) =>
    persistAcpTurnTranscript({
      ...common,
      runId,
      assistantIdempotencyKey: runId,
      finalText: "Done",
      terminalOutcome: { reason: "completed", status: "ok" },
      turnUsage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
    });
  await persistTurn("run-acp-first", 120, 30);
  await persistTurn("run-acp-zero", 0, 0);
  expect(await readSnapshot(common)).toMatchObject({ inputTokens: 0, outputTokens: 0 });
});
