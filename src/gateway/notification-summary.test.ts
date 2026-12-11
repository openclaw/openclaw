import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { FailoverError } from "../agents/failover/error.js";
import { prepareOperatorModelPolicy } from "../agents/operator-model-policy.js";
import { mockPublishedUtilityModel } from "../agents/test-helpers/published-utility-model.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { NotificationSummarySource } from "./notification-intent.js";
import { createNotificationSummarizer } from "./notification-summary.js";

const mocks = vi.hoisted(() => ({
  prepareOwner: vi.fn<() => Promise<{ operatorAuthority?: AdmittedRunOperatorAuthority }>>(
    async () => ({}),
  ),
  auth: vi.fn(async (_route: { provider: string; model: string }) => true),
  run: vi.fn(async (_params: Record<string, unknown>) => ({ text: "Fixed it." })),
}));

// mock-isolation: session entries come from a fixture, not the session store.
vi.mock("../config/sessions/session-accessor.entry.js", () => ({
  loadSessionEntryReadOnly: () => ({
    sessionId: "session-1",
    providerOverride: "local",
    modelOverride: "chat",
    authProfileOverride: "local:session",
  }),
}));
// mock-isolation: the transcript is a fixture, not a stored session file.
vi.mock("../config/sessions/transcript.js", () => ({
  readRecentUserAssistantTextForSession: async () => [{ role: "user", text: "Fix login." }],
}));
// mock-isolation: model-policy authority is outside these summary tests.
vi.mock("./session-activity-summary-authority.js", () => ({
  createActivitySummaryAuthority: () => ({ prepare: mocks.prepareOwner, release: () => {} }),
}));
vi.mock("../agents/utility-completion.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/utility-completion.js")>()),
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
    mocks.run.mockClear();
    mocks.auth.mockClear();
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

  it("summarizes a pinned session on its own provider and account in Auto", async () => {
    mockPublishedUtilityModel("local", "chat", "local:session");

    const summarize = createNotificationSummarizer({
      getRuntimeConfig: () => ({ agents: { defaults: { model: "primary/chat" } } }),
      timeoutMs: 60_000,
    });
    await expect(summarize(source)).resolves.toBe("Fixed it.");
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        provider: "local",
        model: "chat",
        authProfileId: "local:session",
      }),
    );
  });

  it("prepares an allowed notification route and skips forbidden candidates during retries", async () => {
    const restricted: OpenClawConfig = {
      agents: {
        entries: { research: {} },
        defaults: {
          model: "primary/chat",
          utilityModel: {
            fallbacks: ["denied/first", "allowed/small", "denied/next", "allowed/backup"],
          },
        },
      },
    };
    mocks.prepareOwner.mockResolvedValueOnce({
      operatorAuthority: createTestOperatorAuthority({
        profileId: "owner",
        scopes: ["operator.write"],
        modelPolicy: prepareOperatorModelPolicy({
          cfg: restricted,
          policy: { sourceAgent: "research", allow: ["allowed/*"] },
          manifestPlugins: [],
        }),
      }),
    });
    mocks.auth.mockImplementationOnce(async ({ provider }) => provider === "allowed");
    mocks.run
      .mockRejectedValueOnce(new FailoverError("Unavailable", { reason: "server_error" }))
      .mockResolvedValueOnce({ text: "Finished." });
    const summarize = createNotificationSummarizer({
      getRuntimeConfig: () => restricted,
      timeoutMs: 60_000,
    });
    await expect(summarize(source)).resolves.toBe("Finished.");
    expect(mocks.auth).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ provider: "allowed", model: "small" }),
    );
    expect(mocks.run.mock.calls.map(([{ provider, model }]) => [provider, model])).toEqual([
      ["allowed", "small"],
      ["allowed", "backup"],
    ]);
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
    // A generous bound: cold module loading in the test worker is not model time.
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
