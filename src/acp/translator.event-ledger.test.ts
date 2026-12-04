import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createSqliteAcpEventLedger, type AcpEventLedger } from "./event-ledger.js";
import {
  createTestAcpEventLedger,
  withTestAcpEventLedgerDatabase,
} from "./event-ledger.test-support.js";
import {
  createLoadSessionRequest,
  createNewSessionRequest,
} from "./translator.bridge-test-helpers.js";
import { createPromptScenario } from "./translator.scenario.test-support.js";

async function createHarness(
  eventLedger: AcpEventLedger,
  options: { load?: string; rejectSend?: boolean; key?: string; messages?: unknown[] } = {},
) {
  const h = createPromptScenario({
    eventLedger,
    sessions: [],
    request: (method, params) => {
      const messages = options.messages ?? [];
      if (method === "chat.history" && params?.sessionKey === options.key) {
        return params?.cursor === "earlier"
          ? { messages: messages.slice(0, 2) }
          : { messages: messages.slice(2), olderCursor: "earlier" };
      }
      return method === "sessions.get" ? { messages: messages.slice(2) } : {};
    },
    send: () => {
      if (options.rejectSend) {
        throw new Error("send failed before acceptance");
      }
      return { ok: true };
    },
  });
  const { agent, sessionStore } = h;
  const sessionId = options.load ?? (await agent.newSession(createNewSessionRequest())).sessionId;
  if (options.load) {
    await agent.loadSession(createLoadSessionRequest(sessionId));
  }
  const session = sessionStore.getSession(sessionId);
  if (!session) {
    throw new Error("missing ACP session");
  }
  const ref = { sessionId, sessionKey: session.sessionKey };
  const event = (name: string, payload: Record<string, unknown>) =>
    h.event(name, { sessionKey: ref.sessionKey, ...payload });
  return {
    ref,
    event,
    request: h.request,
    updates: () => h.sessionUpdate.mock.calls.map(([n]) => n.update),
    start: (text: string) => h.start(sessionId, text),
    chat: (runId: string, state: "delta" | "final", text: string) =>
      event("chat", { runId, state, message: { content: [{ type: "text", text }] } }),
  };
}

async function userPrompts(ledger: AcpEventLedger, ref: { sessionId: string; sessionKey: string }) {
  return (await ledger.readReplay(ref)).events.filter(
    ({ update }) => update.sessionUpdate === "user_message_chunk",
  );
}

function expectReplay(harness: Awaited<ReturnType<typeof createHarness>>) {
  expect(harness.request.mock.calls.map(([method]) => method)).not.toContain("chat.history");
  expect(harness.updates()).toMatchObject([
    { sessionUpdate: "session_info_update" },
    { sessionUpdate: "available_commands_update" },
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Question" } },
    { sessionUpdate: "tool_call", toolCallId: "tool-1" },
    { sessionUpdate: "tool_call_update", toolCallId: "tool-1" },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Answer" } },
    { sessionUpdate: "session_info_update" },
    { sessionUpdate: "session_info_update" },
    { sessionUpdate: "available_commands_update" },
  ]);
}

it("replays complete sessions by ACP ID and Gateway key into one canonical ledger", async () => {
  const ledger = createTestAcpEventLedger();
  let recorded = createDeferred();
  const recordPrompt = ledger.recordUserPrompt.bind(ledger);
  vi.spyOn(ledger, "recordUserPrompt").mockImplementation(async (params) => {
    await recordPrompt(params);
    recorded.resolve();
  });
  const first = await createHarness(ledger);
  const ref = first.ref;
  const { result: prompt, sent } = first.start("Question");
  const runId = await sent;
  await recorded.promise;
  for (const phase of ["start", "result"]) {
    await first.event("agent", {
      runId,
      stream: "tool",
      data: {
        phase,
        toolCallId: "tool-1",
        name: "read",
        args: { path: "src/app.ts" },
        result: { content: [{ type: "text", text: "FILE:src/app.ts" }] },
      },
    });
  }
  await first.chat(runId, "delta", "Answer");
  await first.chat(runId, "final", "Answer");
  await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });

  const second = await createHarness(ledger, { load: ref.sessionId });
  expectReplay(second);
  expect(await userPrompts(ledger, ref)).toHaveLength(1);

  const listed = await createHarness(ledger, { load: ref.sessionKey });
  expectReplay(listed);
  recorded = createDeferred();
  const { result: followUp, sent: followUpSent } = listed.start("Follow-up");
  const followUpRun = await followUpSent;
  await recorded.promise;
  await listed.chat(followUpRun, "final", "Follow-up answer");
  await expect(followUp).resolves.toEqual({ stopReason: "end_turn" });
  expect(await userPrompts(ledger, ref)).toHaveLength(2);
  await expect(ledger.readReplayBySessionId({ sessionId: ref.sessionKey })).resolves.toEqual({
    complete: false,
    events: [],
  });
});

it("reloads the Gateway conversation by ACP ID in a fresh bridge and by Gateway key", async () => {
  await withTestAcpEventLedgerDatabase(async ({ databasePath }) => {
    const ledger = createSqliteAcpEventLedger({ path: databasePath });
    let recorded = createDeferred();
    const recordPrompt = ledger.recordUserPrompt.bind(ledger);
    vi.spyOn(ledger, "recordUserPrompt").mockImplementation(async (params) => {
      await recordPrompt(params);
      recorded.resolve();
    });
    const first = await createHarness(ledger);
    const { result: prompt, sent } = first.start("Question");
    const runId = await sent;
    await recorded.promise;
    await first.chat(runId, "final", "Answer");
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    await ledger.markIncomplete(first.ref);
    // Turns from before the editor attached and after it detached live only in the Gateway.
    const messages = [
      { role: "user", content: "Before attach" },
      { role: "user", content: "Question" },
      { role: "assistant", content: "Answer" },
      { role: "user", content: "After detach" },
    ];
    const reopen = async (handle: string) => {
      const loaded = await createHarness(ledger, {
        load: handle,
        key: first.ref.sessionKey,
        messages,
      });
      expect(
        loaded
          .updates()
          .flatMap((update) =>
            (update.sessionUpdate === "user_message_chunk" ||
              update.sessionUpdate === "agent_message_chunk") &&
            update.content.type === "text"
              ? [update.content.text]
              : [],
          ),
      ).toEqual(["Before attach", "Question", "Answer", "After detach"]);
      return loaded;
    };
    await reopen(first.ref.sessionId);
    const listed = await reopen(first.ref.sessionKey);
    const keyHandle = { sessionId: first.ref.sessionKey };
    await expect(ledger.readSessionBinding(keyHandle)).resolves.toBeUndefined();

    recorded = createDeferred();
    const followUp = listed.start("Follow-up");
    const followUpRun = await followUp.sent;
    await recorded.promise;
    await listed.chat(followUpRun, "final", "Follow-up answer");
    await expect(followUp.result).resolves.toEqual({ stopReason: "end_turn" });
    await expect(ledger.readReplay(first.ref)).resolves.toEqual({ complete: false, events: [] });
    // Incomplete histories are deliberately hidden by replay; inspect the stored follow-up.
    using db = new DatabaseSync(databasePath, { readOnly: true });
    const events = db
      .prepare(
        "SELECT session_id, session_key, update_json FROM acp_replay_events WHERE run_id = ? ORDER BY seq",
      )
      .all(followUpRun);
    expect(
      events.map((row) => ({
        sessionId: row.session_id,
        sessionKey: row.session_key,
        update: JSON.parse(String(row.update_json)),
      })),
    ).toMatchObject([
      {
        ...first.ref,
        update: { sessionUpdate: "user_message_chunk", content: { text: "Follow-up" } },
      },
      {
        ...first.ref,
        update: { sessionUpdate: "agent_message_chunk", content: { text: "Follow-up answer" } },
      },
      { ...first.ref, update: { sessionUpdate: "session_info_update" } },
    ]);
    await expect(ledger.readSessionBinding(keyHandle)).resolves.toBeUndefined();
  });
});

it("does not replay prompts rejected before Gateway acceptance", async () => {
  const ledger = createTestAcpEventLedger();
  const first = await createHarness(ledger, { rejectSend: true });
  await expect(first.start("Never accepted").result).rejects.toThrow(
    "send failed before acceptance",
  );
  expect(await userPrompts(ledger, first.ref)).toHaveLength(0);
  const loaded = await createHarness(ledger, { load: first.ref.sessionId });
  expect(loaded.updates().map((update) => update.sessionUpdate)).not.toContain(
    "user_message_chunk",
  );
});

it("marks replay incomplete when an accepted prompt cannot be recorded", async () => {
  const ledger = createTestAcpEventLedger();
  const incomplete = createDeferred();
  vi.spyOn(ledger, "recordUserPrompt").mockRejectedValue(new Error("ledger write failed"));
  const markIncomplete = ledger.markIncomplete.bind(ledger);
  vi.spyOn(ledger, "markIncomplete").mockImplementation(async (params) => {
    await markIncomplete(params);
    incomplete.resolve();
  });
  const harness = await createHarness(ledger);
  const { result: prompt, sent } = harness.start("Question");
  const runId = await sent;
  await incomplete.promise;
  await harness.chat(runId, "final", "Answer");
  await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
  await expect(ledger.readReplay(harness.ref)).resolves.toEqual({ complete: false, events: [] });
});
