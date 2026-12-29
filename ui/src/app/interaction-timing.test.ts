// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { prepareSessionNavigationHandoff } from "../lib/sessions/navigation-handoff.ts";
import type { ApplicationGateway } from "./gateway.ts";
import {
  CONTROL_UI_INTERACTIONS_METHOD,
  beginControlUiInteraction,
  cancelControlUiPaletteOpen,
  claimControlUiAppOpen,
  claimControlUiSessionSwitch,
  claimControlUiSettingsOpen,
  classifyControlUiErrorOutcome,
  getControlUiSendTiming,
  notifyControlUiPaletteOpen,
  notifyControlUiPaletteVisible,
  registerControlUiSendTiming,
  rekeyControlUiSendTiming,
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
  let matches: { location: { pathname: string }; data: { sessionKey?: string } }[] = [];
  const listeners = new Set<() => void>();
  const router = {
    getState: () => ({ location: pathname ? { pathname } : undefined, matches }),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    router,
    // Like the real router, the previous match stays active while the next one loads.
    navigate: (nextPath: string, sessionKey?: string) => {
      pathname = nextPath;
      for (const listener of listeners) {
        listener();
      }
      matches = [{ location: { pathname: nextPath }, data: { sessionKey } }];
    },
  };
}

function flushRaf() {
  vi.advanceTimersByTime(20);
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
    Reflect.deleteProperty(document, "visibilityState");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("measures owner-driven interactions including retained-then-acked send, settings_open, session_edit, and leaks no content", async () => {
    vi.useFakeTimers();
    const { gateway, requests, setPhase } = createFakeGateway();
    const { router, navigate } = createFakeRouter(null);

    const stop = startControlUiInteractionTiming(gateway, router, "", () => true);

    try {
      setPhase("connected");
      navigate("/chat/main");
      vi.advanceTimersByTime(120);
      claimControlUiAppOpen()?.finish("ok");
      flushRaf();

      // Retained-then-acked send: first attempt stays pending, retry later acks -> records ONCE with full duration
      const submitAt = performance.now();
      registerControlUiSendTiming("run-user-1", submitAt);
      vi.advanceTimersByTime(2_000);
      const firstAttempt = getControlUiSendTiming("run-user-1");
      expect(firstAttempt).not.toBeNull();
      rekeyControlUiSendTiming("run-user-1", "run-user-1-retry");
      vi.advanceTimersByTime(3_000);
      const retryAttempt = getControlUiSendTiming("run-user-1-retry");
      expect(retryAttempt).toBe(firstAttempt);
      retryAttempt?.finish("ok");
      flushRaf();
      expect(getControlUiSendTiming("run-user-1-retry")).toBeNull();
      expect(getControlUiSendTiming("run-replay-unregistered")).toBeNull();

      // Settings open settles only when config-page claims and finishes after config load
      navigate("/profile");
      vi.advanceTimersByTime(450);
      claimControlUiSettingsOpen()?.finish("ok");
      flushRaf();

      // Returning from settings to chat does NOT count as a session switch
      navigate("/chat/main");
      expect(claimControlUiSessionSwitch()).toBeNull();

      // Switching between chat sessions binds to chat->chat transition
      navigate("/chat/other");
      vi.advanceTimersByTime(300);
      const switchHandle = claimControlUiSessionSwitch();
      vi.advanceTimersByTime(800);
      switchHandle?.finish("ok");
      flushRaf();

      const editHandle = beginControlUiInteraction("session_edit");
      vi.advanceTimersByTime(95);
      editHandle?.finish("ok");
      flushRaf();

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

      expect(requests.length).toBeGreaterThanOrEqual(1);
      for (const req of requests) {
        expect(req.method).toBe(CONTROL_UI_INTERACTIONS_METHOD);
      }
      const samples = extractSamples(requests);
      expect(samples.map((s) => `${String(s.interaction)}:${String(s.outcome)}`)).toEqual([
        "app_open:ok",
        "send:ok",
        "settings_open:ok",
        "switch_session:ok",
        "session_edit:ok",
        "stop:ok",
        "search_palette:ok",
        "search_session:ok",
        "approval_resolve:ok",
      ]);

      const sendSample = samples.find((s) => s.interaction === "send");
      expect(Number(sendSample?.durationMs)).toBeGreaterThanOrEqual(5_000);
      const settingsSample = samples.find((s) => s.interaction === "settings_open");
      expect(Number(settingsSample?.durationMs)).toBeGreaterThanOrEqual(450);
      const switchSample = samples.find((s) => s.interaction === "switch_session");
      expect(Number(switchSample?.durationMs)).toBeGreaterThanOrEqual(1_100);
      const editSample = samples.find((s) => s.interaction === "session_edit");
      expect(Number(editSample?.durationMs)).toBeGreaterThanOrEqual(95);

      for (const sample of samples) {
        expect(Object.keys(sample).toSorted()).toEqual(["durationMs", "interaction", "outcome"]);
      }
    } finally {
      stop();
    }
  });

  it("cancels a claimed switch when its chat is left, not when its title changes", async () => {
    vi.useFakeTimers();
    const { gateway, requests, setPhase } = createFakeGateway();
    const { router, navigate } = createFakeRouter("/chat/main");
    const stop = startControlUiInteractionTiming(gateway, router, "", () => true);

    try {
      setPhase("connected");
      claimControlUiAppOpen()?.finish("ok");
      flushRaf();

      navigate("/chat/main/first-title-12345678");
      const left = claimControlUiSessionSwitch();
      vi.advanceTimersByTime(3_000);
      navigate("/chat/main");
      navigate("/chat/main/first-title-12345678", "agent:main:first");
      const shown = claimControlUiSessionSwitch();
      vi.advanceTimersByTime(500);
      prepareSessionNavigationHandoff(
        gateway,
        "/chat/main/second-title-12345678",
        "agent:main:first",
      );
      navigate("/chat/main/second-title-12345678", "agent:main:first");
      expect(claimControlUiSessionSwitch()).toBeNull();
      vi.advanceTimersByTime(500);
      left?.finish("ok");
      shown?.finish("ok");
      flushRaf();

      await vi.advanceTimersByTimeAsync(10_000);
      const samples = extractSamples(requests).filter(
        ({ interaction }) => interaction === "switch_session",
      );
      expect(samples.map(({ outcome }) => outcome)).toEqual(["ok"]);
      expect(Number(samples[0]?.durationMs)).toBeGreaterThanOrEqual(1_000);
      expect(Number(samples[0]?.durationMs)).toBeLessThan(3_000);
    } finally {
      stop();
    }
  });

  it("times a switch between chats that share a short id", async () => {
    vi.useFakeTimers();
    const { gateway, setPhase } = createFakeGateway();
    const { router, navigate } = createFakeRouter("/chat/main");
    const stop = startControlUiInteractionTiming(gateway, router, "", () => true);

    try {
      setPhase("connected");
      const open = (slug: string) => {
        const path = `/chat/main/${slug}-12345678`;
        prepareSessionNavigationHandoff(gateway, path, `agent:main:${slug}`);
        navigate(path, `agent:main:${slug}`);
        return claimControlUiSessionSwitch();
      };
      expect(open("alpha")).not.toBeNull();
      expect(open("beta")).not.toBeNull();
    } finally {
      stop();
    }
  });

  it("records in-flight switch_session and send as abandoned with elapsed time when the tab hides", async () => {
    vi.useFakeTimers();
    const { gateway, requests, setPhase } = createFakeGateway();
    const { router, navigate } = createFakeRouter("/chat/main");

    const stop = startControlUiInteractionTiming(gateway, router, "", () => true);

    try {
      setPhase("connected");
      claimControlUiAppOpen()?.finish("ok");
      flushRaf();

      // Start an in-flight switch_session and an in-flight send, wait 4 s, then hide the tab
      navigate("/chat/slow-session");
      const switchHandle = claimControlUiSessionSwitch();
      registerControlUiSendTiming("run-slow-hidden", performance.now());
      vi.advanceTimersByTime(4_000);

      setVisibility("hidden");
      vi.advanceTimersByTime(60_000);
      setVisibility("visible");
      // Late settlement after hide must NOT emit a second sample
      switchHandle?.finish("ok");
      expect(getControlUiSendTiming("run-slow-hidden")).toBeNull();
      flushRaf();

      await vi.advanceTimersByTimeAsync(10_000);
      const samples = extractSamples(requests);
      expect(samples.map((s) => `${String(s.interaction)}:${String(s.outcome)}`)).toEqual([
        "app_open:ok",
        "switch_session:abandoned",
        "send:abandoned",
      ]);
      const abandonedSwitch = samples.find((s) => s.interaction === "switch_session");
      expect(Number(abandonedSwitch?.durationMs)).toBeGreaterThanOrEqual(4_000);
      expect(Number(abandonedSwitch?.durationMs)).toBeLessThan(10_000);
      const abandonedSend = samples.find((s) => s.interaction === "send");
      expect(Number(abandonedSend?.durationMs)).toBeGreaterThanOrEqual(4_000);
      expect(Number(abandonedSend?.durationMs)).toBeLessThan(10_000);
    } finally {
      stop();
    }
  });

  it("preserves samples across retryable UNAVAILABLE busy errors (including batches > half queue) and does not retry non-retryable UNAVAILABLE", async () => {
    vi.useFakeTimers();
    let callCount = 0;
    const holdCall3 = createDeferred<unknown>();
    const { gateway, requests, setPhase } = createFakeGateway(
      [CONTROL_UI_INTERACTIONS_METHOD],
      async () => {
        callCount += 1;
        if (callCount === 1) {
          throw Object.assign(new Error("busy"), { code: "UNAVAILABLE", retryable: true });
        }
        if (callCount === 2) {
          return { accepted: 2 };
        }
        if (callCount === 3) {
          return await holdCall3.promise;
        }
        if (callCount === 4) {
          throw Object.assign(new Error("busy-160"), { code: "UNAVAILABLE", retryable: true });
        }
        if (callCount === 5) {
          return { accepted: 160 };
        }
        if (callCount === 6) {
          throw Object.assign(new Error("ambiguous"), { code: "UNAVAILABLE", retryable: false });
        }
        if (callCount === 7) {
          return { accepted: 1 };
        }
        throw Object.assign(new Error("disabled"), {
          code: "UNAVAILABLE",
          details: { reason: "diagnostics-disabled" },
        });
      },
    );
    const { router } = createFakeRouter("/overview");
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
      const secondBatch = extractSamples([requests[1]!]);
      expect(secondBatch.map((s) => `${String(s.interaction)}:${String(s.outcome)}`)).toEqual([
        "app_open:ok",
        "search_palette:ok",
      ]);

      // Build a 160-sample refused batch (> half of 256-sample queue) and verify zero samples are dropped.
      for (let i = 0; i < 64; i += 1) {
        beginControlUiInteraction("session_edit")?.finish("ok");
      }
      flushRaf();
      expect(requests).toHaveLength(3);
      for (let i = 0; i < 96; i += 1) {
        beginControlUiInteraction("session_edit")?.finish("ok");
      }
      flushRaf();
      holdCall3.reject(
        Object.assign(new Error("busy-64"), { code: "UNAVAILABLE", retryable: true }),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests).toHaveLength(4);
      expect(extractSamples([requests[3]!])).toHaveLength(160);

      // New samples arriving between the 160-sample refusal and the 10 s timer must NOT fire extra flushes.
      for (let i = 0; i < 3; i += 1) {
        beginControlUiInteraction("session_edit")?.finish("ok");
      }
      flushRaf();
      await Promise.resolve();
      expect(requests).toHaveLength(4);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests).toHaveLength(5);
      expect(extractSamples([requests[4]!])).toHaveLength(163);

      // Non-retryable UNAVAILABLE must NOT re-queue (avoid double-counting already-ingested batch).
      notifyControlUiPaletteOpen();
      notifyControlUiPaletteVisible();
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests).toHaveLength(6);

      beginControlUiInteraction("stop")?.finish("ok");
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests).toHaveLength(7);
      expect(
        extractSamples([requests[6]!]).map((s) => `${String(s.interaction)}:${String(s.outcome)}`),
      ).toEqual(["stop:ok"]);

      // diagnostics-disabled stops collection permanently.
      notifyControlUiPaletteOpen();
      notifyControlUiPaletteVisible();
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests).toHaveLength(8);

      notifyControlUiPaletteOpen();
      notifyControlUiPaletteVisible();
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests).toHaveLength(8);
    } finally {
      holdCall3.resolve({ accepted: 0 });
      stop();
    }
  });

  it("binds app_open to initial settings presentation and settles non-chat routes that resolve after connect", async () => {
    vi.useFakeTimers();

    // Direct load of /profile must wait for profile presentation claim instead of finishing at connect.
    const profileGw = createFakeGateway();
    const profileRouter = createFakeRouter("/profile");
    const stopProfile = startControlUiInteractionTiming(
      profileGw.gateway,
      profileRouter.router,
      "",
      () => true,
    );
    try {
      profileGw.setPhase("connected");
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(extractSamples(profileGw.requests)).toEqual([]);

      vi.advanceTimersByTime(500);
      claimControlUiAppOpen()?.finish("ok");
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      const profileSamples = extractSamples(profileGw.requests);
      expect(profileSamples.map((s) => `${String(s.interaction)}:${String(s.outcome)}`)).toEqual([
        "app_open:ok",
      ]);
      expect(Number(profileSamples[0]?.durationMs)).toBeGreaterThanOrEqual(10_500);
    } finally {
      stopProfile();
    }

    // Connected before router resolves, then landing on a non-chat/non-settings route settles app_open immediately.
    const deferredGw = createFakeGateway();
    const deferredRouter = createFakeRouter(null);
    const stopDeferred = startControlUiInteractionTiming(
      deferredGw.gateway,
      deferredRouter.router,
      "",
      () => true,
    );
    try {
      deferredGw.setPhase("connected");
      vi.advanceTimersByTime(250);
      deferredRouter.navigate("/overview");
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      const deferredSamples = extractSamples(deferredGw.requests);
      expect(deferredSamples.map((s) => `${String(s.interaction)}:${String(s.outcome)}`)).toEqual([
        "app_open:ok",
      ]);
      expect(Number(deferredSamples[0]?.durationMs)).toBeGreaterThanOrEqual(250);
      expect(claimControlUiAppOpen()).toBeNull();
    } finally {
      stopDeferred();
    }

    const racedGw = createFakeGateway();
    const racedRouter = createFakeRouter("/settings/advanced");
    const racedClaim: { handle: ReturnType<typeof claimControlUiAppOpen> } = { handle: null };
    const unsubscribeEarly = racedGw.gateway.subscribe(() => {
      if (racedGw.gateway.snapshot.phase === "connected" && !racedClaim.handle) {
        racedClaim.handle = claimControlUiAppOpen();
      }
    });
    const stopRaced = startControlUiInteractionTiming(
      racedGw.gateway,
      racedRouter.router,
      "",
      () => true,
    );
    try {
      racedGw.setPhase("connected");
      expect(racedClaim.handle).not.toBeNull();
      vi.advanceTimersByTime(350);
      racedClaim.handle?.finish("ok");
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      const racedSamples = extractSamples(racedGw.requests);
      expect(racedSamples.map((s) => `${String(s.interaction)}:${String(s.outcome)}`)).toEqual([
        "app_open:ok",
      ]);
      expect(Number(racedSamples[0]?.durationMs)).toBeGreaterThanOrEqual(350);
    } finally {
      unsubscribeEarly();
      stopRaced();
    }
  });

  it("retires app_open on hidden startup and when initial non-chat page loaded before late advertisement", async () => {
    vi.useFakeTimers();

    setVisibility("hidden");
    const hiddenGw = createFakeGateway();
    const hiddenRouter = createFakeRouter("/profile");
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

    const lateGw = createFakeGateway([]);
    const lateRouter = createFakeRouter("/profile");
    const stopLate = startControlUiInteractionTiming(
      lateGw.gateway,
      lateRouter.router,
      "",
      () => true,
    );
    try {
      lateGw.setPhase("connected");
      vi.advanceTimersByTime(60_000);
      lateGw.setMethods([CONTROL_UI_INTERACTIONS_METHOD]);
      lateGw.setPhase("connected");
      flushRaf();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(extractSamples(lateGw.requests)).toEqual([]);
    } finally {
      stopLate();
    }
  });
});
