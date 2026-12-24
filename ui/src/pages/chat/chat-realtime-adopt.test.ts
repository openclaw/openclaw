import { beforeEach, expect, it, vi } from "vitest";
import { adoptTalkConsultRun, createInitialChatRealtimeState } from "./chat-realtime.ts";
import { adoptStartedChatRun } from "./run-lifecycle.ts";

vi.mock("./run-lifecycle.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./run-lifecycle.ts")>()),
  adoptStartedChatRun: vi.fn(),
}));

type Host = Parameters<typeof adoptTalkConsultRun>[0];
const host = (overrides: Partial<Host> = {}) =>
  ({
    ...createInitialChatRealtimeState(),
    sessionKey: "agent:main:main",
    chatRunId: null,
    ...overrides,
  }) as Host;

beforeEach(() => vi.mocked(adoptStartedChatRun).mockClear());

it("adopts an accepted Talk consult run for the chat the call belongs to", () => {
  const chat = host();
  adoptTalkConsultRun(chat, { runId: "run-1", sessionKey: "agent:main:main" });
  expect(chat.realtimeTalk.snapshot.realtimeTalkConsultRunId).toBe("run-1");
  expect(adoptStartedChatRun).toHaveBeenCalledExactlyOnceWith(chat, "run-1", expect.any(Number));
});

it("leaves another chat or an already active run alone", () => {
  adoptTalkConsultRun(host(), { runId: "run-1", sessionKey: "agent:main:other" });
  adoptTalkConsultRun(host({ chatRunId: "run-0" }), {
    runId: "run-1",
    sessionKey: "agent:main:main",
  });
  expect(adoptStartedChatRun).not.toHaveBeenCalled();
});
