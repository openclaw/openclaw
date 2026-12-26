import { afterEach, describe, expect, it, vi } from "vitest";
import { FailoverError } from "../agents/failover/error.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as pluginMetadata from "../plugins/current-plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import type { NotificationSummarySource } from "./notification-intent.js";
import { createNotificationSummarizer } from "./notification-summary.js";

const mocks = vi.hoisted(() => ({
  entry: vi.fn<() => object>(() => ({ sessionId: "session-1" })),
  run: vi.fn(async (_params: Record<string, unknown>) => ({ text: "Fixed it." })),
}));

// mock-isolation: session entries come from a fixture, not the session store.
vi.mock("../config/sessions/session-accessor.entry.js", () => ({
  loadSessionEntryReadOnly: mocks.entry,
}));
// mock-isolation: the transcript is a fixture, not a stored session file.
vi.mock("../config/sessions/transcript.js", () => ({
  readRecentUserAssistantTextForSession: async () => [{ role: "user", text: "Fix login." }],
}));
vi.mock("../agents/utility-completion.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/utility-completion.js")>()),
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
    vi.restoreAllMocks();
    mocks.run.mockClear();
  });

  it.each([
    ["local", undefined, undefined, "local", undefined],
    ["local", "local:mine", undefined, "local", "local:mine"],
    ["primary", undefined, undefined, "primary", "work"],
    ["plain", undefined, undefined, undefined, undefined],
    ["plain", "plain:mine", "backup/small@service", "backup", "service"],
    [undefined, undefined, undefined, "primary", "work"],
  ] as const)(
    "notification pin %s, account %s, fallback %s",
    async (providerOverride, authProfileOverride, fallback, provider, authProfileId) => {
      vi.spyOn(pluginMetadata, "getCurrentPluginMetadataSnapshot").mockReturnValue(
        createPluginMetadataSnapshotFixture({
          plugins: ["primary", "local"].map((id) => ({
            id,
            modelCatalog: { providers: { [id]: { defaultUtilityModel: "small", models: [] } } },
          })),
        }),
      );
      mocks.entry.mockReturnValueOnce({
        sessionId: "session-1",
        providerOverride,
        modelOverride: providerOverride && "other",
        authProfileOverride,
      });
      const defaults = {
        model: "primary/chat@work",
        utilityModel: fallback ? { fallbacks: [fallback] } : undefined,
      };
      const summarize = createNotificationSummarizer({
        getRuntimeConfig: () => ({ agents: { defaults } }),
        timeoutMs: 60_000,
      });
      const text = await summarize(source);
      if (!provider) {
        expect(mocks.run).not.toHaveBeenCalled();
        expect(text).toBeUndefined();
        return;
      }
      expect(mocks.run).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ provider, model: "small", authProfileId }),
      );
      expect(text).toBe("Fixed it.");
    },
  );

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

  it("redacts secrets the model echoes", async () => {
    const summarize = createNotificationSummarizer({
      getRuntimeConfig: () => cfg,
      generate: async () => "Rotated the key sk-proj-abcdefghijklmnopqrstuvwxyz0123456789.",
    });

    const summary = await summarize(source);
    expect(summary).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });
});
