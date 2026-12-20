// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApplicationGateway } from "./gateway.ts";
import {
  CONTROL_UI_INTERACTIONS_METHOD,
  beginControlUiInteraction,
  cancelControlUiPaletteOpen,
  claimControlUiAppOpen,
  claimControlUiSendTiming,
  claimControlUiSessionSwitch,
  classifyControlUiErrorOutcome,
  notifyControlUiPaletteOpen,
  notifyControlUiPaletteVisible,
  registerControlUiSendTiming,
  startControlUiInteractionTiming,
} from "./interaction-timing.ts";

type GatewaySnapshot = ApplicationGateway["snapshot"];

function createFakeGateway(
  initialMethods: string[] = [CONTROL_UI_INTERACTIONS_METHOD],
  onRequest?: (method: string, params: unknown) => Promise<unknown>,
) {
  const listeners = new Set<() => void>();
  const requests: Array<{ method: string; params: unknown }> = [];
  let revision = 1;
  let phase: GatewaySnapshot["phase"] = "connecting";
  let methods = initialMethods;

  const snapshot = (): GatewaySnapshot =>
    // SAFETY: minimal fake snapshot for unit test of interaction-timing transport.
    ({
      phase,
      client:
        phase === "connected"
          ? {
              request: async (method: string, params?: unknown) => {
                requests.push({ method, params });
                if (onRequest) {
                  return await onRequest(method, params);
                }
                return { accepted: 1 };
              },
            }
          : null,
      hello:
        phase === "connected"
          ? {
              features: { methods },
              auth: { role: "operator", scopes: ["operator.write"] },
            }
          : null,
    }) as unknown as GatewaySnapshot;

  // SAFETY: minimal fake gateway for unit test of interaction-timing lifecycle.
  const gateway = {
    get snapshot() {
      return snapshot();
    },
    get connectionRevision() {
      return revision;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as ApplicationGateway;

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    gateway,
    requests,
    setPhase: (next: GatewaySnapshot["phase"]) => {
      phase = next;
      notify();
    },
    setMethods: (next: string[]) => {
      methods = next;
      notify();
    },
    switchConnection: () => {
      revision += 1;
      phase = "connecting";
      notify();
    },
  };
}

function createFakeRouter(initialPath: string | null = null) {
  let pathname = initialPath;
  const listeners = new Set<() => void>();
  const router = {
    getState: () => ({ location: pathname ? { pathname } : undefined }),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    router,
    navigate: (nextPath: string) => {
      pathname = nextPath;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

function installFakeRaf() {
  const rafQueue: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});

  return {
    flushRaf: () => {
      while (rafQueue.length > 0) {
        const cb = rafQueue.shift()!;
        cb(performance.now());
      }
    },
  };
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

function extractSamples(requests: Array<{ method: string; params: unknown }>) {
  return requests.flatMap((req) => {
    const rawParams = req.params;
    if (rawParams && typeof rawParams === "object" && "samples" in rawParams) {
      const list = rawParams.samples;
      if (Array.isArray(list)) {
        return list as Array<Record<string, unknown>>;
      }
    }
    return [];
  });
}

describe("startControlUiInteractionTiming", () => {
  afterEach(() => {
    setVisibility("visible");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("measures owner-driven interactions including queued send wait, excludes replays, binds chat switches, and leaks no content", async () => {
    vi.useFakeTimers();
    const { flushRaf } = installFakeRaf();
    const { gateway, requests, setPhase } = createFakeGateway();
    const { router, navigate } = createFakeRouter(null);

    const stop = startControlUiInteractionTiming(gateway, router, "", () => true);

    try {
      // 1. app_open settles when initial chat hydration finishes, not merely on connected
      setPhase("connected");
      navigate("/chat/main");
      vi.advanceTimersByTime(120);
      const appOpenHandle = claimControlUiAppOpen();
      appOpenHandle?.finish("ok");
      flushRaf();

      // 2. Queued send measures from submission (including 2 s queue wait); automatic replay returns null
      const submitAt = performance.now();
      registerControlUiSendTiming("run-user-1", submitAt);
      vi.advanceTimersByTime(2_000);
      const sendHandle = claimControlUiSendTiming("run-user-1");
      vi.advanceTimersByTime(50);
      sendHandle?.finish("ok");
      flushRaf();
      expect(claimControlUiSendTiming("run-replay-unregistered")).toBeNull();

      // 3. Canonicalizing /chat -> /chat/main or returning from /settings does NOT count as a switch
      navigate("/chat");
      navigate("/chat/main");
      expect(claimControlUiSessionSwitch()).toBeNull();
      navigate("/settings");
      navigate("/chat/main");
      expect(claimControlUiSessionSwitch()).toBeNull();

      // 4. Switching between chat sessions binds to the chat->chat transition
      navigate("/chat/other");
      vi.advanceTimersByTime(300);
      const switchHandle = claimControlUiSessionSwitch();
      vi.advanceTimersByTime(800);
      switchHandle?.finish("ok");
      flushRaf();

      // 5. Stop + cancelled/reopened palette + search + approval_resolve
      const stopHandle = beginControlUiInteraction("stop");
      vi.advanceTimersByTime(25);
      stopHandle?.finish("ok");
      flushRaf();

      notifyControlUiPaletteOpen();
      vi.advanceTimersByTime(5_000);
      cancelControlUiPaletteOpen();
      notifyControlUiPaletteOpen();
      vi.advanceTimersByTime(15);
      notifyControlUiPaletteVisible();
      flushRaf();

      const searchHandle = beginControlUiInteraction("search_session");
      vi.advanceTimersByTime(800);
      searchHandle?.finish("ok");
      flushRaf();

      const approvalHandle = beginControlUiInteraction("approval_resolve");
      vi.advanceTimersByTime(12);
      approvalHandle?.finish("ok");
      flushRaf();

      expect(classifyControlUiErrorOutcome({ code: "CLIENT_TIMEOUT" })).toBe("timeout");
      expect(classifyControlUiErrorOutcome({ code: "CLIENT_ABORTED" })).toBeNull();
      expect(classifyControlUiErrorOutcome(new Error("boom"))).toBe("error");

      await vi.advanceTimersByTimeAsync(10_000);

      expect(requests).toHaveLength(1);
      expect(requests[0]?.method).toBe(CONTROL_UI_INTERACTIONS_METHOD);
      const samples = extractSamples(requests);
      expect(samples.map((s) => `${String(s.interaction)}:${String(s.outcome)}`)).toEqual([
        "app_open:ok",
        "send:ok",
        "switch_session:ok",
        "stop:ok",
        "search_palette:ok",
        "search_session:ok",
        "approval_resolve:ok",
      ]);

      const sendSample = samples.find((s) => s.interaction === "send");
      expect(Number(sendSample?.durationMs)).toBeGreaterThanOrEqual(2050);
      const switchSample = samples.find((s) => s.interaction === "switch_session");
      expect(Number(switchSample?.durationMs)).toBeGreaterThanOrEqual(1100);
      const paletteSample = samples.find((s) => s.interaction === "search_palette");
      expect(Number(paletteSample?.durationMs)).toBeGreaterThanOrEqual(15);
      expect(Number(paletteSample?.durationMs)).toBeLessThan(100);

      for (const sample of samples) {
        expect(Object.keys(sample).toSorted()).toEqual(["durationMs", "interaction", "outcome"]);
      }
    } finally {
      stop();
    }
  });

  it("retires in-flight measurements when the tab becomes hidden and skips starting while hidden", async () => {
    vi.useFakeTimers();
    const { flushRaf } = installFakeRaf();
    const { gateway, requests, setPhase } = createFakeGateway();
    const { router } = createFakeRouter("/settings");

    const stop = startControlUiInteractionTiming(gateway, router, "", () => true);

    try {
      setPhase("connected");
      flushRaf();

      // Start search + send, hide tab before they finish -> both must be retired, not recorded
      const searchHandle = beginControlUiInteraction("search_session");
      registerControlUiSendTiming("run-hidden", performance.now());
      setVisibility("hidden");
      vi.advanceTimersByTime(60_000);
      setVisibility("visible");
      searchHandle?.finish("ok");
      expect(claimControlUiSendTiming("run-hidden")).toBeNull();
      flushRaf();

      setVisibility("hidden");
      expect(beginControlUiInteraction("stop")).toBeNull();
      setVisibility("visible");

      // Disconnect, hide tab during outage, then return and reconnect -> reconnect is discarded
      setPhase("reconnecting");
      setVisibility("hidden");
      vi.advanceTimersByTime(120_000);
      setVisibility("visible");
      setPhase("connected");
      flushRaf();

      await vi.advanceTimersByTimeAsync(10_000);
      const samples = extractSamples(requests);
      expect(samples.map((s) => s.interaction)).toEqual(["app_open"]);
    } finally {
      stop();
    }
  });

  it("resumes exports after transient UNAVAILABLE busy errors and stops only on diagnostics-disabled", async () => {
    vi.useFakeTimers();
    const { flushRaf } = installFakeRaf();
    let callCount = 0;
    const { gateway, requests, setPhase } = createFakeGateway(
      [CONTROL_UI_INTERACTIONS_METHOD],
      async () => {
        callCount += 1;
        if (callCount === 1) {
          throw Object.assign(new Error("busy"), { code: "UNAVAILABLE" });
        }
        if (callCount === 2) {
          return { accepted: 1 };
        }
        throw Object.assign(new Error("disabled"), {
          code: "UNAVAILABLE",
          details: { reason: "diagnostics-disabled" },
        });
      },
    );
    const { router } = createFakeRouter("/settings");
    const stop = startControlUiInteractionTiming(gateway, router, "", () => true);

    try {
      setPhase("connected");
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests).toHaveLength(1);

      notifyControlUiPaletteOpen();
      notifyControlUiPaletteVisible();
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests).toHaveLength(2);

      notifyControlUiPaletteOpen();
      notifyControlUiPaletteVisible();
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests).toHaveLength(3);

      notifyControlUiPaletteOpen();
      notifyControlUiPaletteVisible();
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests).toHaveLength(3);
    } finally {
      stop();
    }
  });

  it("does not collect or export samples when the Gateway does not advertise the method", async () => {
    vi.useFakeTimers();
    const { flushRaf } = installFakeRaf();
    const { gateway, requests, setPhase, setMethods } = createFakeGateway([]);
    const { router } = createFakeRouter("/settings");

    const stop = startControlUiInteractionTiming(gateway, router, "", () => true);

    try {
      setPhase("connected");
      flushRaf();
      expect(beginControlUiInteraction("send")).toBeNull();

      setMethods([CONTROL_UI_INTERACTIONS_METHOD]);
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);

      const samples = extractSamples(requests);
      expect(samples.some((s) => s.interaction === "send")).toBe(false);
    } finally {
      stop();
    }
  });

  it("retires app_open on hidden startup and when initial hydration completed before late advertisement", async () => {
    vi.useFakeTimers();
    const { flushRaf } = installFakeRaf();

    // Case A: started in a hidden tab -> becoming visible later must not report hidden interval as app_open
    setVisibility("hidden");
    const hiddenGw = createFakeGateway();
    const hiddenRouter = createFakeRouter("/settings");
    const stopHidden = startControlUiInteractionTiming(
      hiddenGw.gateway,
      hiddenRouter.router,
      "",
      () => true,
    );
    try {
      vi.advanceTimersByTime(60_000);
      setVisibility("visible");
      hiddenGw.setPhase("connected");
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(extractSamples(hiddenGw.requests)).toEqual([]);
    } finally {
      stopHidden();
    }

    // Case B: initial chat hydration completed before method was advertised -> late refresh must not emit app_open
    const lateGw = createFakeGateway([]);
    const lateRouter = createFakeRouter("/chat/main");
    const stopLate = startControlUiInteractionTiming(
      lateGw.gateway,
      lateRouter.router,
      "",
      () => true,
    );
    try {
      lateGw.setPhase("connected");
      expect(claimControlUiAppOpen()).toBeNull();
      vi.advanceTimersByTime(30_000);
      lateGw.setMethods([CONTROL_UI_INTERACTIONS_METHOD]);
      lateGw.setPhase("connected");
      expect(claimControlUiAppOpen()).toBeNull();
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(extractSamples(lateGw.requests)).toEqual([]);
    } finally {
      stopLate();
    }
  });
});
