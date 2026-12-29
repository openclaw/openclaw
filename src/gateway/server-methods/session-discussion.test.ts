import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as labels from "../../auto-reply/reply/conversation-label-generator.js";
import * as sessionAccessor from "../../config/sessions/session-accessor.js";
import * as entryReader from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  areDiagnosticsEnabledForProcess,
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../../infra/diagnostic-events.js";
import type { SessionDiscussionProvider } from "../../plugins/session-discussion-registry.js";
import { createDeferredCore } from "../../shared/deferred.js";
import * as skills from "../../skills/discovery/chat-commands.js";
import { expectRpcFailure } from "../rpc-frame.test-support.js";
import * as transcript from "../session-transcript-title-reader.js";
import { sessionDiscussionHandlers } from "./session-discussion.js";
import { fixedStoreOwnershipConfig } from "./sessions-fixed-store.test-support.js";

const mocks = vi.hoisted(() => ({
  emitSessionTitleChanged: vi.fn(),
  generateTitle: vi.fn<typeof import("../dashboard-session-title.js").maybeGenerateSessionTitle>(),
  getProvider: vi.fn(),
  loadSessionEntry: vi.fn<() => Promise<{ sessionId?: string; label?: string } | undefined>>(),
  warn: vi.fn(),
}));

vi.mock("../../plugins/session-discussion-registry.js", () => ({
  getSessionDiscussionProvider: mocks.getProvider,
}));
// mock-isolation: Capture title delegation without starting title generation or persistence workers.
vi.mock(import("../dashboard-session-title.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  maybeGenerateSessionTitle: mocks.generateTitle,
}));
// mock-isolation: Capture title lifecycle notifications without starting Gateway broadcast workers.
vi.mock("./session-change-event.js", () => ({
  emitSessionTitleChanged: mocks.emitSessionTitleChanged,
}));
// mock-isolation: Discussion fixtures own selected targets and rows without admitting physical stores.
vi.mock("../session-utils-store-lookup.js", () => ({
  withGatewaySessionStoreTarget: async (
    _params: unknown,
    consume: (target: unknown) => unknown,
  ) => {
    const entry = await mocks.loadSessionEntry();
    return consume({
      agentId: "main",
      canonicalKey: sessionKey,
      storePath,
      storeKeys: [sessionKey],
      store: entry ? { [sessionKey]: { ...entry, updatedAt: 1 } } : {},
    });
  },
}));

const cfg: OpenClawConfig = {};
const sessionKey = "agent:main:thread";
const storePath = "/tmp/openclaw/sessions.sqlite";

type Method = "session.discussion.info" | "session.discussion.open";

async function invoke(
  method: Method = "session.discussion.open",
  params: Record<string, unknown> = { sessionKey },
  runtimeConfig: OpenClawConfig = cfg,
) {
  const calls: Array<{ ok: boolean; payload?: unknown; error?: unknown }> = [];
  await sessionDiscussionHandlers[method]?.({
    req: { type: "req", id: method, method, params: {} },
    params,
    client: null,
    isWebchatConnect: () => false,
    respond: (ok, payload, error) => calls.push({ ok, payload, error }),
    context: { getRuntimeConfig: () => runtimeConfig, logGateway: { warn: mocks.warn } } as never,
  });
  return calls[0];
}

function provider() {
  const info = vi.fn<SessionDiscussionProvider["info"]>().mockResolvedValue({
    state: "open",
    embedUrl: "https://chat.example/embed/thread",
    openUrl: "https://chat.example/thread",
  });
  const open = vi.fn<SessionDiscussionProvider["open"]>().mockResolvedValue({ state: "available" });
  const value = { id: "test", info, open } satisfies SessionDiscussionProvider;
  mocks.getProvider.mockReturnValue(value);
  return value;
}

describe("session discussion gateway methods", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) {
      mock.mockReset();
    }
    mocks.generateTitle.mockResolvedValue(true);
    mocks.loadSessionEntry.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("skips naming when there is no provider or only info is requested", async () => {
    expect(await invoke()).toMatchObject({ ok: true, payload: { state: "none" } });
    const registered = provider();
    expect(await invoke("session.discussion.info")).toMatchObject({
      ok: true,
      payload: { state: "open" },
    });
    expect(registered.info).toHaveBeenCalledExactlyOnceWith({ sessionKey, agentId: "main" });
    expect(mocks.loadSessionEntry).not.toHaveBeenCalled();
  });

  it("admits bare fixed-store keys only through their persisted owner", async () => {
    const registered = provider();
    mocks.loadSessionEntry.mockResolvedValue({ sessionId: "session-ops-global" });
    const ownedConfig: OpenClawConfig = fixedStoreOwnershipConfig("/tmp/shared-sessions.sqlite");

    expect(
      await invoke("session.discussion.open", { sessionKey: "global" }, ownedConfig),
    ).toMatchObject({ ok: true, payload: { state: "available" } });
    expect(registered.open).toHaveBeenCalledWith({
      sessionKey: "global",
      agentId: "ops",
    });

    const ownerlessConfig: OpenClawConfig = {
      ...ownedConfig,
      agents: { ownership: "explicit", entries: { ops: {}, research: {} } },
    };
    expectRpcFailure(
      await invoke("session.discussion.info", { sessionKey: "global" }, ownerlessConfig),
      { code: "INVALID_REQUEST", message: expect.stringContaining("has no explicit owner") },
    );
    expect(registered.info).not.toHaveBeenCalled();
  });

  it("delegates title generation to the canonical session and publishes its title event", async () => {
    mocks.loadSessionEntry.mockResolvedValue({ sessionId: "session-1" });
    const identity = { sessionKey, sessionId: "session-1", agentId: "main" };
    mocks.generateTitle.mockImplementation(async ({ onTitleStateChanged }) => {
      onTitleStateChanged?.();
      return true;
    });
    const registered = provider();

    expect(
      await invoke("session.discussion.open", { sessionKey: "agent:main:thread-alias" }),
    ).toMatchObject({ ok: true, payload: { state: "available" } });
    expect(registered.open).toHaveBeenCalledWith({
      sessionKey: "agent:main:thread-alias",
      agentId: "main",
    });

    expect(mocks.generateTitle).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...identity, storePath }),
    );
    expect(
      mocks.generateTitle.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    ).toBeLessThan(registered.open.mock.invocationCallOrder[0] ?? Number.NEGATIVE_INFINITY);
    expect(mocks.emitSessionTitleChanged).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining(identity),
    );
  });

  const shortWait = { "session-title": 90_000, "gateway.discussion-title-wait": 500 };
  it.each([
    ["defaults", {}, 0, 75_000, 10_000],
    ["90s session title", { "session-title": 90_000 }, 0, 75_000, 10_000],
    ["short discussion override", shortWait, 0, 75_000, 500],
    ["long discussion override", { "gateway.discussion-title-wait": 65_000 }, 0, 75_000, 65_000],
    ["slow lookup", shortWait, 2_000, 0, 500],
    ["lookup and model share the wait", shortWait, 300, 400, 500],
    ["title ready before cutoff", shortWait, 100, 200, 300],
  ] as const)(
    "opens on time and publishes the title: %s",
    async (_case, timeouts, lookupMs, modelMs, openAtMs) => {
      vi.useFakeTimers();
      const delay = (ms: number) =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, ms);
        });
      const sessionId = "session-timeout";
      mocks.loadSessionEntry.mockImplementation(async () => {
        if (lookupMs) {
          await delay(lookupMs);
        }
        return { sessionId };
      });
      mocks.generateTitle.mockImplementation(async ({ onTitleStateChanged }) => {
        if (modelMs) {
          await delay(modelMs);
        }
        onTitleStateChanged?.();
        return true;
      });
      const registered = provider();
      const reply = vi.fn();
      const request = invoke("session.discussion.open", { sessionKey }, { timeouts }).then(reply);
      await vi.advanceTimersByTimeAsync(openAtMs - 1);
      expect(registered.open).not.toHaveBeenCalled();
      expect(reply).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(registered.open).toHaveBeenCalledExactlyOnceWith({ sessionKey, agentId: "main" });
      expect(reply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ok: true, payload: { state: "available" } }),
      );
      await request;

      const titleAtMs = lookupMs + modelMs;
      if (titleAtMs > openAtMs) {
        expect(mocks.emitSessionTitleChanged).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(titleAtMs - openAtMs);
      }
      expect(mocks.emitSessionTitleChanged).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({ sessionKey, sessionId }),
      );
      expect(mocks.loadSessionEntry).toHaveBeenCalledOnce();
      expect(mocks.generateTitle).toHaveBeenCalledOnce();
      expect(registered.open).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["lookup outlasts budget", 1_000, 2_000, 2_000, null, false],
    ["model outlasts remaining budget", 1_000, 750, 1_100, 250, false],
    ["long budget", 90_000, 2_000, 22_000, 88_000, true],
    ["unset budget", undefined, 2_000, 2_100, 15_000, true],
    ["zero is not an override", 0, 2_000, 2_100, 15_000, true],
  ] as const)(
    "keeps the title deadline independent of the discussion response: %s",
    async (_case, budget, lookupAt, finishAt, remaining, saves) => {
      const owner = await vi.importActual<typeof import("../dashboard-session-title.js")>(
        "../dashboard-session-title.js",
      );
      mocks.generateTitle.mockImplementation(owner.maybeGenerateSessionTitle);
      const entry: SessionEntry = { sessionId: "session-deadline", updatedAt: 1 };
      const lookup = createDeferredCore<SessionEntry>();
      mocks.loadSessionEntry.mockReturnValue(lookup.promise);
      vi.spyOn(entryReader, "readSessionEntryReadOnlyInWorker").mockResolvedValue(entry);
      vi.spyOn(skills, "prepareSkillCommandsForWorkspace").mockResolvedValue([]);
      vi.spyOn(transcript, "readSessionTitleFieldsFromTranscriptAsync").mockResolvedValue({
        firstUserMessage: "Plan the next release",
        lastMessagePreview: null,
      });
      const started = createDeferredCore();
      const modelResult = createDeferredCore<string>();
      const model = vi
        .spyOn(labels, "generateConversationLabelWithFallback")
        .mockImplementation(() => {
          started.resolve();
          return modelResult.promise;
        });
      const write = vi
        .spyOn(sessionAccessor, "patchSessionEntryCore")
        .mockImplementation(async (_scope, update, options) => {
          const patch = await update(entry, { existingEntry: entry });
          if (patch) {
            options?.workerGuard?.assertMutationAllowed?.();
            Object.assign(entry, patch);
          }
          return entry;
        });
      const notifications: Array<string | undefined> = [];
      mocks.emitSessionTitleChanged.mockImplementation(() => notifications.push(entry.displayName));
      const registered = provider();
      vi.useFakeTimers();
      const runtimeConfig: OpenClawConfig = {
        agents: { defaults: { model: "openai/test-model", utilityModel: "" } },
        timeouts: {
          "gateway.discussion-title-wait": 500,
          ...(budget === undefined ? {} : { "session-title": budget }),
        },
      };
      const request = invoke("session.discussion.open", { sessionKey }, runtimeConfig);
      await vi.advanceTimersByTimeAsync(499);
      expect(registered.open).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(registered.open).toHaveBeenCalledExactlyOnceWith({ sessionKey, agentId: "main" });
      expect(await request).toMatchObject({ ok: true, payload: { state: "available" } });
      expect(notifications).toEqual([]);

      await vi.advanceTimersByTimeAsync(lookupAt - 500);
      lookup.resolve(entry);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.generateTitle).toHaveBeenCalledOnce();
      const title = mocks.generateTitle.mock.results[0]?.value;
      if (remaining !== null) {
        await Promise.race([started.promise, title]);
        await vi.advanceTimersByTimeAsync(finishAt - lookupAt);
      }
      modelResult.resolve("Release planning");
      await title;
      expect({
        modelBudgets: model.mock.calls.map(([params]) => params.timeoutMs),
        writes: write.mock.calls.length,
        storedTitle: entry.displayName,
        notifications,
      }).toEqual({
        modelBudgets: remaining === null ? [] : [remaining],
        writes: saves ? 1 : 0,
        storedTitle: saves ? "Release planning" : undefined,
        notifications:
          remaining === null ? [] : [undefined, saves ? "Release planning" : undefined],
      });
    },
  );

  it.each([
    ["missing row", undefined],
    ["missing session ID", {}],
    ["manual title", { sessionId: "manually-named", label: "Keep this title" }],
  ] as const)("opens without generating a title for a %s", async (_case, entry) => {
    mocks.loadSessionEntry.mockResolvedValue(entry);
    const registered = provider();
    expect(await invoke()).toMatchObject({ ok: true, payload: { state: "available" } });
    expect(registered.open).toHaveBeenCalledOnce();
    expect(mocks.generateTitle).not.toHaveBeenCalled();
    expect(mocks.emitSessionTitleChanged).not.toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it.each(["lookup", "generation"] as const)("observes a late %s failure once", async (stage) => {
    vi.useFakeTimers();
    const failed = createDeferredCore<never>();
    if (stage === "lookup") {
      mocks.loadSessionEntry.mockReturnValue(failed.promise);
    } else {
      mocks.loadSessionEntry.mockResolvedValue({ sessionId: "session-failure" });
      mocks.generateTitle.mockReturnValue(failed.promise);
    }
    const registered = provider();
    const request = invoke("session.discussion.open", { sessionKey }, { timeouts: shortWait });
    await vi.advanceTimersByTimeAsync(500);
    expect(registered.open).toHaveBeenCalledOnce();
    expect(await request).toMatchObject({ ok: true, payload: { state: "available" } });
    failed.reject(new Error("optional naming failed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("optional naming failed"),
    );
    expect(mocks.emitSessionTitleChanged).not.toHaveBeenCalled();
    expect(registered.open).toHaveBeenCalledOnce();
  });

  it("returns a retryable error when the provider throws from open", async () => {
    const registered = provider();
    registered.open.mockRejectedValueOnce(new Error("provider failed"));
    const previousDiagnostics = areDiagnosticsEnabledForProcess();
    const phases: DiagnosticEventPayload[] = [];
    const stop = onTrustedInternalDiagnosticEvent((event) => phases.push(event), {
      include: ["diagnostic.phase.completed"],
    });
    setDiagnosticsEnabledForProcess(true);
    try {
      expectRpcFailure(await invoke(), { code: "UNAVAILABLE" });
      await waitForDiagnosticEventsDrained();
      expect(phases).toEqual([
        expect.objectContaining({
          type: "diagnostic.phase.completed",
          name: "session.discussion.open.provider",
          durationMs: expect.any(Number),
        }),
      ]);
      expect(JSON.stringify(phases)).not.toContain(sessionKey);
      expect(JSON.stringify(phases)).not.toContain("provider failed");
    } finally {
      stop();
      setDiagnosticsEnabledForProcess(previousDiagnostics);
    }
  });
});
