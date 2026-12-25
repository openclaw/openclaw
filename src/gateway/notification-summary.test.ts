import { afterEach, describe, expect, it, vi } from "vitest";
import { FailoverError } from "../agents/failover/error.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { NotificationSummarySource } from "./notification-intent.js";
import { createNotificationSummarizer } from "./notification-summary.js";

const mocks = vi.hoisted(() => ({
  run: vi.fn(async (_params: Record<string, unknown>) => ({ text: "Fixed it." })),
  loadSessionEntry: vi.fn(
    (_scope: { agentId: string; sessionKey: string; storePath: string }) =>
      ({ sessionId: "session-1" }) as { sessionId: string } | undefined,
  ),
}));

// mock-isolation: the fixture utility route must not read the real model catalog.
vi.mock("../agents/utility-model.js", () => ({
  resolveUtilityModelRefForAgent: () => "fixture/small",
}));
// mock-isolation: session entries come from a fixture, not the session store.
vi.mock("../config/sessions/session-accessor.entry.js", () => ({
  loadSessionEntryReadOnly: mocks.loadSessionEntry,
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
    mocks.loadSessionEntry.mockReset();
    mocks.loadSessionEntry.mockReturnValue({ sessionId: "session-1" });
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

  it("redacts sensitive scheduled-task output before dispatching to the utility provider", async () => {
    mocks.run.mockClear();
    mocks.run.mockResolvedValueOnce({ text: "Sync finished with no action needed." });
    const summarize = createNotificationSummarizer({
      getRuntimeConfig: () => cfg,
      timeoutMs: 60_000,
    });

    await expect(
      summarize({
        kind: "scheduled-task-finished",
        sessionKey: "agent:research:cron:sync:run:sess-1",
        agentId: "research",
        jobId: "sync",
        sessionId: "sess-1",
        jobName: "Nightly Sync",
        reply: [
          "Synced 3 buckets.",
          "API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
          "Authorization: Bearer superSecretBearerToken9876543210",
          "password=synthetic-secret-pass",
          "Visit https://auth.example.com/device and enter code WXYZ-5678",
        ].join("\n"),
      }),
    ).resolves.toBe("Sync finished with no action needed.");

    const rawPrompt = mocks.run.mock.calls[0]?.[0]?.prompt;
    const outboundPrompt = typeof rawPrompt === "string" ? rawPrompt : "";
    expect(outboundPrompt).toContain("Synced 3 buckets.");
    expect(outboundPrompt).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(outboundPrompt).not.toContain("superSecretBearerToken9876543210");
    expect(outboundPrompt).not.toContain("synthetic-secret-pass");
    expect(outboundPrompt).not.toContain("https://auth.example.com/device");
    expect(outboundPrompt).not.toContain("WXYZ-5678");
  });

  it("redacts complete long script output before bounding utility provider input to 4,000 chars", async () => {
    mocks.run.mockClear();
    mocks.run.mockResolvedValueOnce({ text: "Long script completed cleanly." });
    const cfgWithCustomPattern = {
      ...cfg,
      logging: { redactPatterns: ["CUSTOM_TOKEN=[A-Z0-9_-]+"] },
    } as OpenClawConfig;
    const summarize = createNotificationSummarizer({
      getRuntimeConfig: () => cfgWithCustomPattern,
      timeoutMs: 60_000,
    });
    const tail = "a".repeat(3_980);
    const longReply = [
      "Header line before boundary.",
      "Visit https://auth.example.com/device and enter code ZXCV-9876",
      `CUSTOM_TOKEN=customSecretBoundary999 API_KEY=splitSecretBoundary12345\n${tail}`,
    ].join("\n");

    await expect(
      summarize({
        kind: "scheduled-task-finished",
        sessionKey: "agent:research:cron:script:run:sess-long",
        agentId: "research",
        jobId: "script",
        sessionId: "sess-long",
        jobName: "Long Script",
        reply: longReply,
      }),
    ).resolves.toBe("Long script completed cleanly.");

    const rawPrompt = mocks.run.mock.calls[0]?.[0]?.prompt;
    const parsed = JSON.parse(typeof rawPrompt === "string" ? rawPrompt : "{}") as {
      reply?: string;
    };
    expect(parsed.reply?.length).toBeLessThanOrEqual(4_000);
    expect(parsed.reply).not.toContain("customSecretBoundary999");
    expect(parsed.reply).not.toContain("splitSecretBoundary12345");
    expect(parsed.reply).not.toContain("ZXCV-9876");
    expect(parsed.reply).not.toContain("https://auth.example.com/device");
  });

  it("binds scheduled-task-finished summaries to the recorded or matching retained run session", async () => {
    mocks.run.mockClear();
    mocks.run.mockResolvedValueOnce({ text: "Briefing ready." });
    mocks.loadSessionEntry.mockImplementation(({ sessionKey }) =>
      sessionKey === "agent:research:cron:briefing" ? { sessionId: "sess-42" } : undefined,
    );
    const summarize = createNotificationSummarizer({
      getRuntimeConfig: () => cfg,
      timeoutMs: 60_000,
    });

    await expect(
      summarize({
        kind: "scheduled-task-finished",
        sessionKey: "agent:research:cron:briefing:run:sess-42",
        agentId: "research",
        jobId: "briefing",
        sessionId: "sess-42",
        jobName: "Briefing",
        reply: "Posted daily briefing.",
      }),
    ).resolves.toBe("Briefing ready.");
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(mocks.run.mock.calls[0]?.[0]).toMatchObject({
      sessionId: "sess-42",
      sessionKey: "agent:research:cron:briefing",
    });

    mocks.run.mockClear();
    await expect(
      summarize({
        kind: "scheduled-task-finished",
        sessionKey: "agent:research:cron:briefing:run:sess-stale",
        agentId: "research",
        jobId: "briefing",
        sessionId: "sess-stale",
        jobName: "Briefing",
        reply: "Stale briefing.",
      }),
    ).resolves.toBeUndefined();
    expect(mocks.run).not.toHaveBeenCalled();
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
