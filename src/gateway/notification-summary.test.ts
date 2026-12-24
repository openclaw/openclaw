import { afterEach, describe, expect, it, vi } from "vitest";
import { FailoverError } from "../agents/failover/error.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { NotificationSummarySource } from "./notification-intent.js";
import { createNotificationSummarizer } from "./notification-summary.js";

const mocks = vi.hoisted(() => ({
  run: vi.fn(async (_params: Record<string, unknown>) => ({ text: "Fixed it." })),
}));

// mock-isolation: the fixture utility route must not read the real model catalog.
vi.mock("../agents/utility-model.js", () => ({
  resolveUtilityModelRefForAgent: () => "fixture/small",
}));
// mock-isolation: session entries come from a fixture, not the session store.
vi.mock("../config/sessions/session-accessor.entry.js", () => ({
  loadSessionEntryReadOnly: () => ({ sessionId: "session-1" }),
}));
// mock-isolation: the transcript is a fixture, not a stored session file.
vi.mock("../config/sessions/transcript.js", () => ({
  readRecentUserAssistantTextForSession: async () => [{ role: "user", text: "Fix login." }],
}));
// mock-isolation: model-policy authority is outside these summary tests.
vi.mock("./session-activity-summary-authority.js", () => ({
  createActivitySummaryAuthority: () => ({ prepare: async () => ({}), release: () => {} }),
}));
vi.mock("../agents/utility-completion.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/utility-completion.js")>()),
  prepareUtilityCompletionForAgent: async () => ({
    provider: "fixture",
    model: "first",
    agentId: "research",
    useUtilityModel: true,
  }),
  hasAvailableUtilityCompletionAuth: async () => true,
}));
// mock-isolation: model I/O is a fixture so no provider is called.
vi.mock("../agents/isolated-completion.js", () => ({ runIsolatedCompletion: mocks.run }));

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

  it("runs the configured utility chain when its primary model is unusable", async () => {
    mocks.run.mockImplementation(async (params) => {
      if (params.model === "first") {
        throw new FailoverError("This model doesn't support chat; pick another model.", {
          reason: "format",
          provider: "fixture",
          model: "first",
          code: "model_chat_unsupported",
        });
      }
      return { text: "Fixed it." };
    });
    const chained = {
      agents: {
        defaults: { utilityModel: { primary: "fixture/first", fallbacks: ["fixture/second"] } },
      },
    } as unknown as OpenClawConfig;
    const summarize = createNotificationSummarizer({
      getRuntimeConfig: () => chained,
      timeoutMs: 60_000,
    });

    await expect(summarize(source)).resolves.toBe("Fixed it.");
    expect(mocks.run.mock.calls.map(([params]) => params.model)).toEqual(["first", "second"]);
    const params = mocks.run.mock.calls[1]![0];
    expect(params).toMatchObject({
      provider: "fixture",
      purpose: "notification-summary",
      systemPrompt: expect.stringMatching(/\S/),
    });
    expect(JSON.parse(String(params.prompt))).toEqual({ request: "Fix login.", reply: "Done." });
  });

  it("summarizes scheduled-task-finished outcomes with the automation name", async () => {
    mocks.run.mockClear();
    mocks.run.mockResolvedValueOnce({ text: "Daily digest ready; no action needed." });
    const summarize = createNotificationSummarizer({
      getRuntimeConfig: () => cfg,
      timeoutMs: 60_000,
    });

    await expect(
      summarize({
        kind: "scheduled-task-finished",
        sessionKey: "agent:research:main",
        agentId: "research",
        jobName: "Daily Digest",
        reply: "Checked 4 feeds and posted today's summary.",
      }),
    ).resolves.toBe("Daily digest ready; no action needed.");
    expect(JSON.parse(String(mocks.run.mock.calls[0]?.[0]?.prompt))).toEqual({
      automation: "Daily Digest",
      reply: "Checked 4 feeds and posted today's summary.",
    });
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
