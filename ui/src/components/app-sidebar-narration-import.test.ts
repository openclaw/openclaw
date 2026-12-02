/* @vitest-environment jsdom */
import { beforeEach, expect, it, vi } from "vitest";
import "../test-helpers/app-sidebar-suite.ts";
import {
  createGatewayHarness,
  createSessionsHarness,
  mountSidebar,
} from "../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";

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
  // The Gateway can deliver one update before the lazy factory returns its owner.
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

it("shows the targeted background digest before presentation initializes and keeps it after failure", async () => {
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
  let beforeRenderer: string | undefined;
  const publish = (next: string) =>
    gateway.publishEvent("session.narration", { sessionKey: backgroundKey, runId, text: next });
  narration.beforeCreate.mockImplementationOnce(() => {
    if (backgroundSubscriptions.has(backgroundKey)) {
      publish(text);
      beforeRenderer = sidebar.sidebarNarrationLines.get(backgroundKey);
    }
  });
  narration.create.mockImplementationOnce(() => {
    throw new Error("Narration presentation unavailable");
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
  expect(beforeRenderer).toBe(text);
  await waitForSolid(() => expect(preview()?.textContent).toBe(text));
  publish("HEARTBEAT_OK");
  expect(sidebar.sidebarNarrationLines.has(backgroundKey)).toBe(false);
  // A transient gap keeps the last public subtitle, not the control token.
  await sidebar.updateComplete;
  expect(preview()?.textContent).toBe(text);
  gateway.publishEvent("chat", {
    sessionKey: backgroundKey,
    runId,
    state: "delta",
    deltaText: "A bare fragment is not a public snapshot.",
  });
  expect(sidebar.sidebarNarrationLines.has(backgroundKey)).toBe(false);
  publish("<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nPrivate scaffolding.");
  expect(sidebar.sidebarNarrationLines.has(backgroundKey)).toBe(false);
  // The row intentionally holds a public line for two seconds before replacement.
  const started = Date.now();
  using now = vi.spyOn(Date, "now").mockReturnValue(started + 2_001);
  publish("Earlier. Background checks passed.");
  await waitForSolid(() => expect(preview()?.textContent).toBe("Background checks passed."));
  now.mockReturnValue(started + 4_002);
  gateway.publishEvent("session.observer", {
    sessionKey: backgroundKey,
    runId,
    revision: 1,
    updatedAt: 10_000,
    headline: "Reviewing the background checks",
    health: "on-track",
  });
  publish("A later digest must not override the observer.");
  await waitForSolid(() => expect(preview()?.textContent).toBe("Reviewing the background checks"));
  const previous = sessions.sessions.captureConnectionScope()!;
  gateway.publish({ selfUser: { id: "other-reader", name: "Other reader" } });
  expect(sessions.sessions.isConnectionScopeCurrent(previous)).toBe(false);
  publish("New reader progress.");
  expect(sidebar.sidebarNarrationLines.get(backgroundKey)).toBe("New reader progress.");
});
