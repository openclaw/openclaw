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
  loadSessionTarget: vi.fn(),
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
    const selected = mocks.loadSessionTarget();
    return consume({
      ...selected.target,
      canonicalKey: selected.canonicalKey,
      storePath: selected.storePath,
      storeKeys: [selected.canonicalKey],
      store: selected.entry ? { [selected.canonicalKey]: selected.entry } : {},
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
    context: { getRuntimeConfig: () => runtimeConfig } as never,
  });
  return calls[0];
}

function mockSession(sessionId?: string): void {
  mocks.loadSessionTarget.mockReturnValue({
    canonicalKey: sessionKey,
    entry: sessionId ? { sessionId, updatedAt: 1 } : undefined,
    storePath,
    target: { agentId: "main" },
  });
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
    mockSession(undefined);
  });

  afterEach(() => vi.useRealTimers());

  it("returns none when open has no provider", async () => {
    expect(await invoke()).toMatchObject({ ok: true, payload: { state: "none" } });
  });

  it("admits bare fixed-store keys only through their persisted owner", async () => {
    const registered = provider();
    mockSession("session-ops-global");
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
    mockSession("session-1");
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

  it.each([
    ["defaults", {}, 10_000],
    ["90s session title", { "session-title": 90_000 }, 10_000],
    [
      "short discussion override",
      { "session-title": 90_000, "gateway.discussion-title-wait": 500 },
      500,
    ],
    ["long discussion override", { "gateway.discussion-title-wait": 65_000 }, 65_000],
  ] as const)(
    "opens at the optional wait cutoff and publishes the later title: %s",
    async (_case, timeouts, waitMs) => {
      vi.useFakeTimers();
      mockSession("session-timeout");
      const started = createDeferredCore();
      mocks.generateTitle.mockImplementation(async ({ onTitleStateChanged }) => {
        started.resolve();
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 75_000);
        });
        onTitleStateChanged?.();
        return true;
      });
      const registered = provider();
      const reply = vi.fn();
      const request = invoke("session.discussion.open", { sessionKey }, { timeouts }).then(reply);
      await started.promise;
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(registered.open).not.toHaveBeenCalled();
      expect(reply).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(reply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ok: true,
          payload: { state: "available" },
        }),
      );
      await request;
      expect(mocks.emitSessionTitleChanged).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(75_000 - waitMs);
      expect(mocks.emitSessionTitleChanged).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({ sessionKey, sessionId: "session-timeout" }),
      );
      expect(registered.open).toHaveBeenCalledOnce();
      expect(mocks.generateTitle).toHaveBeenCalledOnce();
    },
  );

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
