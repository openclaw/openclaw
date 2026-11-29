import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { NotificationSummarySource } from "./notification-intent.js";
import { createNotificationSummarizer } from "./notification-summary.js";

const mocks = vi.hoisted(() => ({
  run: vi.fn(async (_params: Record<string, unknown>) => ({ text: "Fixed it." })),
}));

// mock-isolation: The utility route, session entry and transcript are fixtures; the summary
// composes them and must make exactly one completion attempt.
vi.mock("../agents/utility-model.js", () => ({
  resolveUtilityModelRefForAgent: () => "fixture/small",
}));
vi.mock("../config/sessions/session-accessor.entry.js", () => ({
  loadSessionEntryReadOnly: () => ({ sessionId: "session-1" }),
}));
vi.mock("../config/sessions/transcript.js", () => ({
  readRecentUserAssistantTextForSession: async () => [{ role: "user", text: "Fix login." }],
}));
vi.mock("./session-activity-summary-authority.js", () => ({
  createActivitySummaryAuthority: () => ({ prepare: async () => ({}), release: () => {} }),
}));
vi.mock("../agents/utility-completion.js", () => ({
  prepareUtilityCompletionForAgent: async () => ({
    provider: "fixture",
    model: "small",
    useUtilityModel: true,
  }),
  hasAvailableUtilityCompletionAuth: async () => true,
  runUtilityCompletion: mocks.run,
}));

const source: NotificationSummarySource = {
  kind: "agent-finished",
  sessionKey: "agent:research:main",
  agentId: "research",
  reply: "Done.",
};
const cfg = {} as OpenClawConfig;

describe("notification summaries", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns the sanitized generated text", async () => {
    const generate = vi.fn(async () => "  Fixed the **login** loop.\n\nNothing needed.  ");
    const summarize = createNotificationSummarizer({ getRuntimeConfig: () => cfg, generate });

    await expect(summarize(source)).resolves.toBe("Fixed the login loop. Nothing needed.");
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({ source, cfg, timeoutMs: 4_000 }),
    );
  });

  it("gives up at the time bound and aborts the generation", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const generate = vi.fn(
      (params: { signal: AbortSignal }) =>
        new Promise<string>(() => {
          signal = params.signal;
        }),
    );
    const summarize = createNotificationSummarizer({
      getRuntimeConfig: () => cfg,
      timeoutMs: 3_000,
      generate,
    });

    const pending = summarize(source);
    await vi.advanceTimersByTimeAsync(3_000);

    await expect(pending).resolves.toBeUndefined();
    expect(signal?.aborted).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("sends without a summary when generation fails, without retrying", async () => {
    const generate = vi.fn(async () => {
      throw new Error("provider unavailable");
    });
    const summarize = createNotificationSummarizer({ getRuntimeConfig: () => cfg, generate });

    await expect(summarize(source)).resolves.toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("makes one utility attempt, without the fallback chain", async () => {
    const summarize = createNotificationSummarizer({ getRuntimeConfig: () => cfg });

    await expect(summarize(source)).resolves.toBe("Fixed it.");
    expect(mocks.run).toHaveBeenCalledTimes(1);
    const params = mocks.run.mock.calls[0]![0];
    expect(params).not.toHaveProperty("useUtilityModel");
    expect(params).toMatchObject({
      provider: "fixture",
      model: "small",
      purpose: "notification-summary",
    });
    expect(String(params.systemPrompt)).toContain("Never include tool output");
    expect(JSON.parse(String(params.prompt))).toEqual({ request: "Fix login.", reply: "Done." });
  });

  it("redacts secrets the model echoes", async () => {
    const summarize = createNotificationSummarizer({
      getRuntimeConfig: () => cfg,
      generate: async () => "Rotated the key sk-proj-abcdefghijklmnopqrstuvwxyz0123456789.",
    });

    const summary = await summarize(source);
    expect(summary).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });
});
