import * as runtime from "openclaw/plugin-sdk/agent-harness-runtime";
import { afterEach, expect, it, vi } from "vitest";
import type { PersistedUserTurnMessage } from "../../../../src/sessions/user-turn-input.types.js";
import { runCodexAgentEndHook } from "./run-attempt-lifecycle.js";

afterEach(() => vi.restoreAllMocks());

it.each(["channel", "foreground"] as const)(
  "projects recorder-owned replay authors on the real Codex agent-end seam: %s",
  async (delivery) => {
    const message = {
      role: "user",
      content: "replayed input",
      timestamp: 1,
      idempotencyKey: "accepted",
    };
    const row = {
      ...message,
      provenance: { kind: "external_user" },
      __openclaw: {
        senderId: "profile-alice",
        senderIdentity: { type: "profile", id: "profile-alice" },
        transport: { clients: [{ id: "openclaw-android", mode: "ui" }] },
      },
    } as PersistedUserTurnMessage;
    const hook = vi
      .spyOn(
        runtime,
        delivery === "channel" ? "runAgentEndSideEffectsAsync" : "awaitAgentEndSideEffects",
      )
      .mockResolvedValue(undefined);
    const params = {
      config: {},
      ...(delivery === "channel" ? { messageChannel: "webchat" } : {}),
      userTurnTranscriptRecorder: { getPersistedMessage: () => row },
    } as Parameters<typeof runCodexAgentEndHook>[0];
    const hookParams = {
      event: { messages: [message], success: true },
      ctx: { agentId: "main", sessionId: "session", runId: "run" },
    } as Parameters<typeof runCodexAgentEndHook>[1];
    await runCodexAgentEndHook(params, hookParams);
    const projected = hook.mock.calls[0]?.[0].event.acceptedInputAuthors;
    expect(projected?.inputs).toEqual([
      { message, author: { type: "profile", id: "profile-alice" } },
    ]);
    expect(projected?.inputs[0]?.message).toBe(message);
  },
);
