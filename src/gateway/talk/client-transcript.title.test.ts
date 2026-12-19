import { beforeEach, describe, expect, it, vi } from "vitest";
import { appendTalkClientTranscript } from "./client-transcript.js";

const mocks = vi.hoisted(() => ({
  readEntry: vi.fn(),
  generateTitle: vi.fn(),
}));

vi.mock("../../config/sessions/session-entry-read-runtime.js", () => ({
  readSessionEntryReadOnlyInWorker: mocks.readEntry,
}));
vi.mock("../../talk/client-voice-session.js", () => ({
  appendClientVoiceTranscript: vi.fn(),
}));
vi.mock("../../process/gateway-work-admission.js", () => ({
  runWithGatewayIndependentRootWorkContinuation: (run: () => Promise<void>) => run(),
}));
vi.mock("../../shared/chat-content.js", () => ({ extractTextFromChatContent: vi.fn() }));
vi.mock("../dashboard-session-title.js", () => ({
  buildDashboardSessionTitleSource: ({ message }: { message: string }) => message,
  isDashboardSessionTitleCandidate: () => true,
  maybeGenerateDashboardSessionTitle: mocks.generateTitle,
}));
vi.mock("../ws-log.js", () => ({ formatForLog: String }));
vi.mock("../server-methods/session-change-event.js", () => ({
  emitSessionTitleChanged: vi.fn(),
}));

describe("Talk title lifecycle handoff", () => {
  beforeEach(() => {
    mocks.readEntry.mockReset();
    mocks.generateTitle.mockReset().mockResolvedValue(false);
  });

  it("keeps the captured revision when reset occurs during append", async () => {
    const before = { sessionId: "session", lifecycleRevision: "before-reset" };
    const after = { sessionId: "session", lifecycleRevision: "after-reset" };
    let current = before;
    mocks.readEntry.mockImplementation(async () => current);
    const context = { logGateway: { warn: vi.fn() } } as never;
    const scope = { agentId: "main", sessionKey: "agent:main:talk", storePath: "/test/store" };
    const params = {
      ...scope,
      sessionTarget: scope,
      config: {},
      voiceSessionId: "voice",
      entryId: "first",
      role: "user",
      text: "First task",
    } as const;
    const append = vi.fn(async () => {
      current = after;
    });

    await appendTalkClientTranscript(params as never, context, undefined, append as never);
    expect(mocks.generateTitle).toHaveBeenCalledTimes(1);
    expect(mocks.generateTitle.mock.calls[0]?.[0]).toMatchObject({
      ...scope,
      sessionId: "session",
      lifecycleRevision: "before-reset",
    });

    await appendTalkClientTranscript(
      { ...params, entryId: "second", text: "New task" } as never,
      context,
      undefined,
      append as never,
    );
    expect(mocks.generateTitle).toHaveBeenCalledTimes(2);
    expect(mocks.generateTitle.mock.calls[1]?.[0]).toMatchObject({
      ...scope,
      sessionId: "session",
      lifecycleRevision: "after-reset",
    });
  });
});
