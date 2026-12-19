import {
  createMeetingBrowserFixture,
  defineMeetingSessionFlowTests,
  useMeetingTestState,
} from "openclaw/plugin-sdk/test-fixtures";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { describe, expect, it, vi } from "vitest";
import { zoomMeetingsPlugin } from "../index.js";

const resolveZoomMeetingsConfig = zoomMeetingsPlugin.config.resolveConfig;
const testState = useMeetingTestState(createOpenClawTestState);

const URL = "https://zoom.us/j/12345678904?pwd=runtime";
const urlWithPasscode = (passcode: string) => URL.replace("runtime", passcode);

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const pendingManualActions = {
  admission: { reason: "zoom-admission-required", message: "Waiting for host admission." },
  captcha: { reason: "zoom-captcha-required", message: "Complete Zoom's security check." },
  cloudflare: {
    reason: "zoom-cloudflare-challenge-required",
    message: "Complete the Cloudflare check in the OpenClaw browser profile, then retry joining.",
  },
  passcode: { reason: "zoom-passcode-required", message: "Enter the meeting passcode." },
} as const;
type PendingReason = keyof typeof pendingManualActions;

type RuntimeHarnessOptions = {
  inCall?: boolean;
  meetingEnded?: boolean;
  pendingReason?: PendingReason;
  resolveAfterEvaluations?: number;
  resolvedReason?: "captcha" | "in-call";
  tabOpen?: boolean;
};

const pendingManualAction = (reason: PendingReason) => ({ ...pendingManualActions[reason] });

function runtimeHarness(options?: RuntimeHarnessOptions) {
  const pendingReason = options?.pendingReason ?? "passcode";
  let statusEvaluations = 0;
  const harness = createMeetingBrowserFixture({
    url: URL,
    tabId: "zoom-tab",
    title: "Zoom call",
    leaveSessionMatched: true,
    followOpenedUrl: true,
    tabOpen: options?.tabOpen,
    status: (state, script) => {
      statusEvaluations += 1;
      const reportedMeetingEnded = state.meetingEnded;
      if (state.meetingEndedOnce) {
        state.meetingEnded = false;
        state.meetingEndedOnce = false;
      }
      const cleared =
        options?.resolveAfterEvaluations !== undefined &&
        statusEvaluations > options.resolveAfterEvaluations;
      const inCall = cleared && options?.resolvedReason === "in-call" ? true : state.inCall;
      const activeReason =
        cleared && options?.resolvedReason === "captcha" ? "captcha" : pendingReason;
      return {
        inCall,
        meetingEnded: reportedMeetingEnded,
        micMuted: true,
        cameraOff: true,
        ...(!inCall
          ? {
              ...(activeReason === "admission" ? { lobbyWaiting: true } : {}),
              manualAction: pendingManualAction(activeReason),
            }
          : {}),
        ...(state.sessionConflict && script.includes("const allowSessionAdoption = false")
          ? {
              manualAction: {
                reason: "zoom-session-conflict",
                message: "This Zoom tab is owned by another active meeting session.",
              },
            }
          : {}),
        url: state.tabUrl,
        title: "Zoom call",
      };
    },
  });
  harness.state.inCall = options?.inCall ?? true;
  harness.state.meetingEnded = options?.meetingEnded ?? false;
  return harness;
}

type RuntimeInstance = InstanceType<typeof zoomMeetingsPlugin.Runtime>;
type RuntimeHarness = ReturnType<typeof runtimeHarness>;

function runtimeFixture(
  options: {
    harness?: RuntimeHarnessOptions;
    config?: Parameters<typeof resolveZoomMeetingsConfig>[0];
    fullConfig?: ConstructorParameters<typeof zoomMeetingsPlugin.Runtime>[0]["fullConfig"];
  } = {},
) {
  const harness = runtimeHarness(options.harness);
  const runtime = new zoomMeetingsPlugin.Runtime({
    config: resolveZoomMeetingsConfig(
      options.config ?? {
        defaultMode: "transcribe",
        chrome: { waitForInCallMs: 1 },
      },
    ),
    fullConfig: options.fullConfig ?? {},
    runtime: harness.runtime,
    logger,
  });
  testState.track(runtime, { readWarnings: () => logger.warn.mock.calls });
  return { harness, runtime };
}

function browserRequests(harness: RuntimeHarness, path: string) {
  return harness.gatewayRequest.mock.calls.filter(([, params]) => params.path === path);
}

function joinMeeting(
  runtime: RuntimeInstance,
  request: Partial<Parameters<RuntimeInstance["join"]>[0]> = {},
) {
  return runtime.join({ url: URL, mode: "transcribe", ...request });
}

describe("Zoom meeting session flow", () => {
  defineMeetingSessionFlowTests({
    createFixture: runtimeFixture,
    url: URL,
    tabId: "zoom-tab",
    rewrittenUrl: "https://zoom.us/",
    rewrittenUrlTestName: "recovers the tracked tab after Zoom rewrites the in-call URL",
    endedHealth: { inCall: false, manualAction: undefined },
  });

  it("adopts the in-call page statefully after host admission", async () => {
    const { harness, runtime } = runtimeFixture({
      harness: { inCall: false, pendingReason: "admission" },
    });
    const joined = await joinMeeting(runtime);
    harness.state.inCall = true;
    harness.gatewayRequest.mockClear();

    const status = await runtime.status(joined.session.id);

    const statusScript = harness.gatewayRequest.mock.calls
      .filter(([, params]) => params.path === "/act")
      .map(([, params]) => (params.body as { fn?: unknown } | undefined)?.fn)
      .find((fn): fn is string => typeof fn === "string" && fn.includes("const readOnly"));
    expect(statusScript).toContain("const readOnly = false");
    expect(status.session?.chrome?.health).toMatchObject({ inCall: true });
  });

  it("ends the session when the tracked Zoom tab disappears", async () => {
    const { harness, runtime } = runtimeFixture();
    const joined = await joinMeeting(runtime);
    Object.assign(joined.session.chrome?.health ?? {}, {
      providerConnected: true,
      realtimeReady: true,
      audioInputActive: true,
      audioOutputActive: true,
    });
    harness.state.tabOpen = false;

    const status = await runtime.status(joined.session.id);

    expect(status.session).toMatchObject({
      browserLeft: true,
      state: "ended",
      chrome: {
        browserTab: undefined,
        health: {
          inCall: false,
          manualAction: undefined,
          status: "browser-tab-missing",
          providerConnected: false,
          realtimeReady: false,
          audioInputActive: false,
          audioOutputActive: false,
        },
      },
    });
  });

  it.each([
    ["opens a new session instead of reusing one whose Zoom tab disappeared", "missing-tab"],
    [
      "opens a new session when browser verification of a reusable tab fails",
      "verification-failure",
    ],
    ["replaces a reusable session whose realtime bridge closed", "bridge-closed"],
    ["closes a host-ended tab before opening its replacement", "host-ended"],
  ] as const)("%s", async (_title, scenario) => {
    const { harness, runtime } = runtimeFixture({
      config: scenario === "verification-failure" ? { defaultMode: "transcribe" } : undefined,
    });
    const first = await joinMeeting(runtime);
    if (scenario === "missing-tab") {
      harness.state.tabOpen = false;
    } else if (scenario === "verification-failure") {
      harness.state.tabListFailures = 1;
    } else if (scenario === "bridge-closed") {
      Object.assign(first.session.chrome?.health ?? {}, { bridgeClosed: true });
    } else {
      harness.state.inCall = false;
      harness.state.meetingEnded = true;
      harness.state.meetingEndedOnce = true;
    }

    const replacement = await joinMeeting(runtime);

    expect(first.session.state).toBe("ended");
    expect(replacement.session.id).not.toBe(first.session.id);
    if (scenario !== "verification-failure") {
      expect(browserRequests(harness, "/tabs/open")).toHaveLength(2);
    }
  });

  it("rejects and closes the tab when the initial browser status is host-ended", async () => {
    const { harness, runtime } = runtimeFixture({
      harness: { inCall: false, meetingEnded: true },
    });

    await expect(joinMeeting(runtime)).rejects.toThrow("The Zoom meeting has already ended.");

    expect(runtime.list()).toEqual([]);
    expect(
      browserRequests(harness, "/tabs/zoom-tab").filter(([, params]) => params.method === "DELETE"),
    ).toHaveLength(1);
  });

  it("ends the active session when browser status confirms the host ended it", async () => {
    const { harness, runtime } = runtimeFixture();
    const joined = await joinMeeting(runtime);
    harness.state.inCall = false;
    harness.state.meetingEnded = true;

    const status = await runtime.status(joined.session.id);

    expect(status.session).toMatchObject({
      browserLeft: true,
      chrome: { health: { inCall: false, meetingEnded: true } },
      state: "ended",
    });
  });

  it("serializes concurrent corrected passcodes under the meeting join lock", async () => {
    const { harness, runtime } = runtimeFixture({ harness: { inCall: false } });
    const first = await joinMeeting(runtime, { url: urlWithPasscode("old") });

    const [second, third] = await Promise.all([
      joinMeeting(runtime, { url: urlWithPasscode("correct-one") }),
      joinMeeting(runtime, { url: urlWithPasscode("correct-two") }),
    ]);

    expect(first.session.state).toBe("ended");
    expect(second.session.state).toBe("ended");
    expect(third.session.state).toBe("active");
    expect(new Set([first.session.id, second.session.id, third.session.id]).size).toBe(3);
    expect(browserRequests(harness, "/tabs/open")).toHaveLength(3);
  });

  it.each(["in-call", "captcha"] as const)(
    "retries a transient Cloudflare challenge during join until Zoom resolves to %s",
    async (resolvedReason) => {
      vi.useFakeTimers();
      try {
        const { harness, runtime } = runtimeFixture({
          config: { defaultMode: "transcribe", chrome: { waitForInCallMs: 2_000 } },
          harness: {
            inCall: false,
            pendingReason: "cloudflare",
            resolveAfterEvaluations: 1,
            resolvedReason,
          },
        });

        const joining = joinMeeting(runtime);
        await vi.advanceTimersByTimeAsync(750);
        const joined = await joining;

        const joinStatusCalls = browserRequests(harness, "/act").filter(([, params]) => {
          const fn = (params.body as { fn?: unknown } | undefined)?.fn;
          return typeof fn === "string" && fn.includes("const autoJoin = true");
        });
        expect(joinStatusCalls).toHaveLength(2);
        expect(joined.session.chrome?.health).toMatchObject(
          resolvedReason === "in-call"
            ? { inCall: true, manualAction: undefined }
            : { inCall: false, manualAction: { reason: "zoom-captcha-required" } },
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("surfaces a persistent Cloudflare challenge after join timeout and immediately on status", async () => {
    vi.useFakeTimers();
    try {
      const { harness, runtime } = runtimeFixture({
        config: { defaultMode: "transcribe", chrome: { waitForInCallMs: 1_000 } },
        harness: { inCall: false, pendingReason: "cloudflare" },
      });

      const joining = joinMeeting(runtime);
      await vi.advanceTimersByTimeAsync(1_500);
      const joined = await joining;

      expect(joined.session.state).toBe("active");
      expect(joined.session.chrome?.health).toMatchObject({
        inCall: false,
        manualAction: { reason: "zoom-cloudflare-challenge-required" },
      });

      harness.gatewayRequest.mockClear();
      const status = await runtime.status(joined.session.id);

      expect(browserRequests(harness, "/act")).toHaveLength(1);
      expect(status.session?.chrome?.health).toMatchObject({
        inCall: false,
        manualAction: { reason: "zoom-cloudflare-challenge-required" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes cross-agent reassignment through the core join owner", async () => {
    const { harness, runtime } = runtimeFixture({ harness: { inCall: false } });
    const first = await joinMeeting(runtime, {
      agentId: "support",
      url: urlWithPasscode("old"),
    });

    const replacement = await joinMeeting(runtime, {
      agentId: "main",
      url: urlWithPasscode("correct"),
    });

    expect(first.session.state).toBe("ended");
    expect(replacement.session.agentId).toBe("main");
    expect(replacement.session.id).not.toBe(first.session.id);
    expect(browserRequests(harness, "/tabs/open")).toHaveLength(2);
  });
});
