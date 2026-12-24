/* @vitest-environment jsdom */
import { beforeEach, expect, it, vi } from "vitest";
import "../test-helpers/app-sidebar-suite.ts";
import {
  createGatewayHarness,
  createSessionsHarness,
  mountSidebar,
} from "../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";

const narration = vi.hoisted(() => ({
  beforeCreate: vi.fn(),
  create: vi.fn(),
}));

// mock-isolation: fail optional narration initialization without replacing the sidebar owner.
vi.mock("./app-sidebar-session-narration.ts", async (original) => {
  const module = await original<typeof import("./app-sidebar-session-narration.ts")>();
  narration.create.mockImplementation(module.createSidebarNarration);
  return {
    ...module,
    createSidebarNarration: (...args: Parameters<typeof module.createSidebarNarration>) => {
      narration.beforeCreate();
      return narration.create(...args);
    },
  };
});

beforeEach(() => {
  narration.beforeCreate.mockReset();
  narration.create.mockClear();
});

it("keeps navigation usable after narration fails and shows the first update during reactivation", async () => {
  narration.create.mockImplementationOnce(() => {
    throw new Error("Narration chunk unavailable");
  });
  const sessions = createSessionsHarness("main", ["agent:main:run"]);
  const gateway = createGatewayHarness(createTestGatewayClient(vi.fn().mockResolvedValue({})));
  const { sidebar } = await mountSidebar(gateway.gateway, sessions.sessions);
  sidebar.connected = true;
  await sidebar.updateComplete;
  expect(narration.create).not.toHaveBeenCalled();
  sessions.publishList({
    result: {
      ...sessions.result,
      sessions: [{ ...sessions.row("agent:main:run"), hasActiveRun: true, status: "running" }],
    },
  });
  await waitForSolid(() => expect(narration.create).toHaveBeenCalledTimes(1));
  const home = sidebar.querySelector(".sidebar-footer-bar__home");
  expect(home, "Home navigation remains mounted after narration fails").not.toBeNull();
  expect(sidebar.narration).toBeNull();
  sidebar.sidebarLiveActivity = false;
  await sidebar.updateComplete;
  sidebar.sessionsShowPreview = true;
  narration.beforeCreate.mockImplementationOnce(() =>
    gateway.publishEvent("chat", {
      sessionKey: "agent:main:run",
      runId: "first-run",
      state: "delta",
      message: { role: "assistant", content: "Checking the sample report." },
    }),
  );
  sidebar.sidebarLiveActivity = true;
  await waitForSolid(() =>
    expect(sidebar.narration, "Narration recovers after live-activity reactivation").not.toBeNull(),
  );
  await waitForSolid(() =>
    expect(sidebar.querySelector(".sidebar-recent-session__subtitle")?.textContent).toBe(
      "Checking the sample report.",
    ),
  );
  expect(narration.create).toHaveBeenCalledTimes(2);
  expect(sidebar.querySelector(".sidebar-footer-bar__home")).toBe(home);
});

it("shows a held subtitle at its deadline while live activity is off", async () => {
  const key = "agent:main:run";
  const runId = "observed-run";
  const sessions = createSessionsHarness("main", [key]);
  const gateway = createGatewayHarness(createTestGatewayClient(vi.fn().mockResolvedValue({})));
  const { sidebar } = await mountSidebar(gateway.gateway, sessions.sessions);
  sidebar.connected = true;
  sidebar.sidebarLiveActivity = false;
  sidebar.sessionsShowPreview = true;
  await sidebar.updateComplete;
  const publish = (headline: string, revision: number) =>
    sessions.publishList({
      result: {
        ...sessions.result,
        sessions: [
          {
            ...sessions.row(key),
            hasActiveRun: true,
            activeRunIds: [runId],
            status: "running",
            observerDigest: { runId, headline, health: "on-track", revision, updatedAt: revision },
          },
        ],
      },
    });
  const preview = () => sidebar.querySelector(".sidebar-recent-session__subtitle")?.textContent;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    publish("Reading the report", 1);
    flush();
    await vi.advanceTimersByTimeAsync(500);
    flush();
    expect(preview()).toBe("Reading the report");
    publish("Writing the summary", 2);
    flush();
    await vi.advanceTimersByTimeAsync(1_400);
    flush();
    expect(preview()).toBe("Reading the report");
    await vi.advanceTimersByTimeAsync(200);
    flush();
    expect(preview()).toBe("Writing the summary");
    expect(sidebar.narration).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("shows the first targeted narration for a background run while its renderer loads", async () => {
  const openKey = "agent:main:open";
  const backgroundKey = "agent:main:background";
  const runId = "background-run";
  const text = "Checking the background report.";
  const sessions = createSessionsHarness("main", [openKey, backgroundKey]);
  const gateway = createGatewayHarness(createTestGatewayClient(vi.fn().mockResolvedValue({})));
  const { sidebar } = await mountSidebar(gateway.gateway, sessions.sessions);
  sidebar.activeRouteId = "chat";
  sidebar.sessionKey = openKey;
  sidebar.connected = true;
  sidebar.sessionsShowPreview = true;
  await sidebar.updateComplete;

  const backgroundSubscriptions = new Set<string>();
  sessions.subscribeMessages.mockImplementation((key, options) => {
    if (options?.mode === "narration") {
      backgroundSubscriptions.add(key);
    }
    return Promise.resolve({ key, agentId: options?.agentId ?? null });
  });
  narration.beforeCreate.mockImplementationOnce(() => {
    if (backgroundSubscriptions.has(backgroundKey)) {
      gateway.publishEvent("session.narration", { sessionKey: backgroundKey, runId, text });
    }
  });
  sessions.publishList({
    result: {
      ...sessions.result,
      sessions: [
        sessions.row(openKey),
        {
          ...sessions.row(backgroundKey),
          hasActiveRun: true,
          activeRunIds: [runId],
          status: "running",
        },
      ],
    },
  });

  await waitForSolid(() => expect(narration.create).toHaveBeenCalledOnce());
  const preview = () =>
    sidebar.querySelector(
      `[data-session-key="${backgroundKey}"] .sidebar-recent-session__subtitle`,
    );
  await waitForSolid(() => expect(preview()?.textContent).toBe(text));
});
