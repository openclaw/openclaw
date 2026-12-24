import assert from "node:assert/strict";
import { expect, onTestFinished, test } from "vitest";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import {
  onInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { startGatewayServerHarness, type GatewayServerHarness } from "./server.e2e-ws-harness.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "./session-utils-store.js";
import { installGatewayTestHooks, rpcReq } from "./test-helpers.js";

let harness: GatewayServerHarness;
installGatewayTestHooks({
  scope: "suite",
  setup: async () => {
    harness = await startGatewayServerHarness();
  },
  cleanup: async () => harness?.close(),
});

type Message = Parameters<typeof appendTranscriptMessage>[1]["message"];
type Entry = Parameters<typeof replaceSessionEntry>[1];
type Session = {
  entry: Entry;
  scope: { agentId: string; sessionKey: string; sessionId: string; storePath: string };
};

async function append({ scope }: Session, ...messages: Message[]) {
  for (const message of messages) {
    await appendTranscriptMessage(scope, { message });
  }
}

const cases: Array<[string, (session: Session) => Promise<string | void>]> = [
  [
    "transcript-edit",
    async ({ entry, scope }) => {
      const recorder = createUserTurnTranscriptRecorder({
        input: { text: "What is the status?", timestamp: Date.now(), idempotencyKey: "edit:user" },
        target: { ...scope, sessionEntry: entry },
      });
      await recorder.persistApproved();
      assert(recorder.captureModelPromptProjection);
      await recorder.captureModelPromptProjection("[context] What is the status?", () => {});
    },
  ],
  ["invalid-cursor", async () => "not-a-cursor"],
  [
    "missing-transcript",
    async ({ entry, scope }) => {
      await replaceSessionEntry(scope, {
        ...entry,
        sessionId: "never-written",
        updatedAt: Date.now(),
      });
    },
  ],
  [
    "unsupported",
    async ({ entry, scope }) => {
      await replaceSessionEntry(scope, {
        ...entry,
        cliSessionBindings: { "claude-cli": { sessionId: "claude-session" } },
      });
    },
  ],
  [
    "too-large",
    async (session) =>
      append(
        session,
        ...Array.from({ length: 201 }, (_, index) => ({
          role: "user" as const,
          content: `Message ${index}`,
        })),
      ),
  ],
  [
    "history-marker",
    async ({ scope }) => {
      await appendTranscriptEvent(scope, {
        type: "compaction",
        id: "compaction",
        parentId: "old-reply",
        summary: "Summary",
        firstKeptEntryId: "old-reply",
        timestamp: new Date().toISOString(),
      });
    },
  ],
  [
    "display-refresh",
    async (session) =>
      append(session, {
        role: "user",
        content: "Quoted reply",
        __openclaw: { replyToId: "old-reply" },
      }),
  ],
  [
    "pending-error",
    async (session) =>
      append(session, {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "Synthetic failure",
        __openclaw: { runId: "failed-run" },
      }),
  ],
];

test.each(cases)("records why chat.history reset: %s", async (resetReason, change) => {
  const { ws } = await harness.openClient();
  const sessionKey = `agent:main:${resetReason}`;
  expect((await rpcReq(ws, "sessions.create", { key: sessionKey, agentId: "main" })).ok).toBe(true);
  const stored = await loadGatewaySessionEntryReadOnlyAsync(sessionKey, { agentId: "main" });
  assert(stored.entry?.sessionId);
  const session: Session = {
    entry: stored.entry,
    scope: {
      agentId: "main",
      sessionKey,
      sessionId: stored.entry.sessionId,
      storePath: stored.storePath,
    },
  };
  await appendTranscriptMessage(session.scope, {
    eventId: "old-reply",
    message: { role: "assistant", content: "Old reply" },
  });
  const cached = await rpcReq<{ deltaCursor?: string }>(ws, "chat.history", { sessionKey });
  assert(cached.payload?.deltaCursor);
  const cursor = (await change(session)) ?? cached.payload.deltaCursor;

  const observed: unknown[] = [];
  onTestFinished(
    onInternalDiagnosticEvent(
      (event) => {
        if (event.type === "gateway.rpc" && event.phase === "response" && event.chatHistory) {
          observed.push(event.chatHistory);
        }
      },
      { include: ["gateway.rpc"] },
    ),
  );
  const reply = await rpcReq(ws, "chat.history", { sessionKey, cursor });
  await waitForDiagnosticEventsDrained();

  expect(reply).toMatchObject({ ok: true });
  expect(reply.payload).toEqual({ kind: "reset" });
  expect(observed).toMatchObject([{ shape: "cursor", outcome: "reset", resetReason }]);
});
