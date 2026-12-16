import { afterEach, describe, expect, it, vi } from "vitest";
import { FailoverError } from "../agents/failover/error.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { NotificationSummarySource } from "./notification-intent.js";
import { createNotificationSummarizer } from "./notification-summary.js";

const prepared = {
  provider: "fixture",
  model: "first",
  agentId: "research",
  useUtilityModel: true,
};

const mocks = vi.hoisted(() => ({
  read: vi.fn(async () => [{ role: "user", text: "Fix login." }]),
  release: vi.fn<() => void>(),
  prepare: vi.fn(async () => prepared),
  auth: vi.fn(async () => true),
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
  readRecentUserAssistantTextForSession: mocks.read,
}));
// mock-isolation: model-policy authority is outside these summary tests.
vi.mock("./session-activity-summary-authority.js", () => ({
  createActivitySummaryAuthority: () => ({ prepare: async () => ({}), release: mocks.release }),
}));
vi.mock("../agents/utility-completion.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/utility-completion.js")>()),
  prepareUtilityCompletionForAgent: mocks.prepare,
  hasAvailableUtilityCompletionAuth: mocks.auth,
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
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("deducts notification preparation from the isolated completion budget", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    mocks.read.mockImplementationOnce(async () => {
      now = 3_750;
      return [];
    });
    const summarize = createNotificationSummarizer({ getRuntimeConfig: () => cfg });

    await expect(summarize(source)).resolves.toBe("Fixed it.");
    expect(mocks.run).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 250 }));
  });

  it("does not dispatch a recap past the deadline while the timer is still queued", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    mocks.read.mockImplementationOnce(async () => {
      now = 4_001;
      return [];
    });
    const summarize = createNotificationSummarizer({ getRuntimeConfig: () => cfg });

    await expect(summarize(source)).resolves.toBeUndefined();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("does not start auth checks when model preparation outlives cancellation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    mocks.release.mockImplementationOnce(released.resolve);
    mocks.prepare.mockImplementationOnce(async () => {
      started.resolve();
      await resume.promise;
      return prepared;
    });
    const summarize = createNotificationSummarizer({ getRuntimeConfig: () => cfg });

    const result = summarize(source);
    await started.promise;
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(result).resolves.toBeUndefined();
    resume.resolve();
    await released.promise;
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("discards a late result even when its promise settles before the timer runs", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const summarize = createNotificationSummarizer({
      getRuntimeConfig: () => cfg,
      generate: async () => {
        now = 4_000;
        return "Too late.";
      },
    });

    await expect(summarize(source)).resolves.toBeUndefined();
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
    mocks.run.mockRejectedValueOnce(
      new FailoverError("This model doesn't support chat; pick another model.", {
        reason: "format",
        provider: "fixture",
        model: "first",
        code: "model_chat_unsupported",
      }),
    );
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

  it("redacts secrets the model echoes", async () => {
    const summarize = createNotificationSummarizer({
      getRuntimeConfig: () => cfg,
      generate: async () => "Rotated the key sk-proj-abcdefghijklmnopqrstuvwxyz0123456789.",
    });

    const summary = await summarize(source);
    expect(summary).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });
});
