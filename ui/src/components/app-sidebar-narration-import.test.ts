/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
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
  create: vi.fn().mockImplementationOnce(() => {
    throw new Error("Narration chunk unavailable");
  }),
}));

// mock-isolation: fail optional narration initialization without replacing the sidebar owner.
vi.mock("./app-sidebar-session-narration.ts", async (original) => {
  const module = await original<typeof import("./app-sidebar-session-narration.ts")>();
  narration.create.mockImplementation(module.createSidebarNarration);
  return {
    ...module,
    createSidebarNarration: () => {
      narration.beforeCreate();
      return narration.create();
    },
  };
});

it("keeps navigation usable after narration fails and shows the first update during reactivation", async () => {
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
