import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { expectRpcFailure } from "../rpc-frame.test-support.js";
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

  afterEach(() => vi.useRealTimers());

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
