import path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  setRuntimeConfigSnapshot,
  clearRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  findTranscriptEvent,
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { buildPersistedUserTurnMessage } from "../../sessions/user-turn-transcript.js";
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
  ["CLI", "private completions", "Review the worker result", "Report received", "subagent_settle"],
  ["ACP", "private completions", "Review the worker result", "Report received", "subagent_settle"],
  ["ACP", "silent completions", "", "NO_REPLY", ""],
  ["CLI", "heartbeat acknowledgements", "", "HEARTBEAT_OK", ""],
  ["ACP", "heartbeat acknowledgements", "[OpenClaw heartbeat poll]", "HEARTBEAT_OK", ""],
  ["ACP", "truncated acknowledgements", "[OpenClaw heartbeat poll]", "no_r", ""],
  ["ACP", "internal exec prompts", "Background command completed", "NO_REPLY", "exec"],
  ["ACP", "internal restart prompts", "Gateway restarted", "NO_REPLY", "restart"],
])("keeps %s %s out of unread activity", async (runtime, _label, body, finalText, sourceTool) => {
  const privateTurn = sourceTool === "subagent_settle";
  const common = await createSession(body);
  const settled = Date.now() - 60_000;
  const baseline = { ...common.sessionEntry, updatedAt: settled, lastActivityAt: settled };
  await upsertSessionEntryCore({ ...common, sessionEntry: baseline }, baseline);
  const read = () =>
    loadSessionEntry({
      agentId: common.agentId,
      sessionKey: common.sessionKey,
      storePath: common.storePath,
      readConsistency: "latest",
    });
  await persist(
    runtime,
    {
      ...common,
      sessionEntry: baseline,
      sessionStore: { [common.sessionKey]: baseline },
      ...(privateTurn
        ? {
            privateCompletion: true as const,
            inputProvenance: { kind: "inter_session", sourceTool, sourceRole: "subagent" },
          }
        : sourceTool
          ? { inputProvenance: { kind: "internal_system", sourceTool } }
          : {}),
    },
    finalText,
    privateTurn,
  );
  expect(read()?.updatedAt).toBeGreaterThan(settled);
  expect(read()?.lastActivityAt).toBe(settled);
});

it.each(["CLI", "ACP"] as const)(
  "counts a visible %s transcript append as unread activity",
  async (runtime) => {
    const common = await createSession();
    const settled = Date.now() - 60_000;
    const baseline = { ...common.sessionEntry, updatedAt: settled, lastActivityAt: settled };
    await upsertSessionEntryCore({ ...common, sessionEntry: baseline }, baseline);
    await persist(
      runtime,
      { ...common, sessionEntry: baseline, sessionStore: { [common.sessionKey]: baseline } },
      "Report received",
    );
    expect(
      loadSessionEntry({
        agentId: common.agentId,
        sessionKey: common.sessionKey,
        storePath: common.storePath,
        readConsistency: "latest",
      })?.lastActivityAt,
    ).toBeGreaterThan(settled);
  },
);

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
