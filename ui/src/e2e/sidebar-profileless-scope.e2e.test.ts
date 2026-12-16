import type { Page } from "playwright";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { sidebarSessionList } from "./sidebar-contract.test-support.ts";
import { seedSidebarOwnerFilter } from "./sidebar-session-menu.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Personal navigation identity resolution" });

type Scenario = "retry" | "profileless" | "remembered";

async function checkIdentityScope({ page }: { page: Page }, scenario: Scenario) {
  if (scenario === "retry") {
    await page.clock.install();
  }
  const mine = "agent:main:planning";
  const other = "agent:main:research";
  const owners = [
    { type: "human" as const, id: "alex", label: "Alex" },
    { type: "human" as const, id: "sam", label: "Sam" },
  ];
  const sessions = [
    { key: mine, label: "Weekly planning", owner: { actor: owners[0]! } },
    { key: other, label: "Research notes", owner: { actor: owners[1]! } },
  ];
  // A returning browser saved My sessions for Alex; it applies only once Alex is identified.
  await seedSidebarOwnerFilter(page, suite.server.baseUrl, "alex", "owner:alex");
  // Record every row each page load renders, including frames between polls.
  await page.addInitScript(() => {
    const seen = new Set<string>();
    Object.assign(window, { sidebarRowsSeen: seen });
    new MutationObserver(() => {
      for (const row of document.querySelectorAll(".sidebar-recent-session[data-session-key]")) {
        seen.add(row.getAttribute("data-session-key")!);
      }
    }).observe(document, { subtree: true, childList: true });
  });
  const rowsSeen = () =>
    page.evaluate(() => [
      ...(window as unknown as { sidebarRowsSeen: Set<string> }).sidebarRowsSeen,
    ]);
  const gateway = await installMockGateway(page, {
    heldMethods: ["users.self"],
    hasMultipleSessionSharingIdentities: true,
    authMethod: "trusted-proxy",
    featureMethods: [...defaultControlUiFeatureMethods, "users.prefs.get", "users.prefs.set"],
    agentModel: "gpt-5-mini",
    sessions,
    methodResponses: {
      "sessions.list": sidebarSessionList(sessions, {}, owners),
      "users.self": { profile: { id: "alex", displayName: "Alex", emails: [], updatedAt: 1 } },
      "users.prefs.get": {
        status: "ok",
        entries: {
          "ui.railShortcuts": [],
          "new-session.migration.v1": true,
        },
      },
    },
  });
  await page.goto(suite.server.baseUrl + "new");
  await gateway.waitForRequest("users.self");
  const sidebar = page.locator("openclaw-app-sidebar");
  const rows = sidebar.locator(".sidebar-session-content .sidebar-recent-session");
  const ownerFilter = sidebar.locator("#sidebar-session-owner-title .picker-select__label");
  const expectScope = async (label: string, count: number) => {
    await expect.poll(async () => (await ownerFilter.textContent())?.trim()).toBe(label);
    await expect.poll(() => rows.count()).toBe(count);
  };
  // An unresolved, never-remembered profile shows only its own sessions: none are known yet.
  await expect
    .poll(() => sidebar.locator(".sidebar-session-content").getAttribute("aria-busy"))
    .toBe("true");
  expect(await rows.count()).toBe(0);
  await expectScope("My sessions", 0);
  if (scenario === "retry") {
    await gateway.rejectDeferred("users.self", {
      code: "UNAVAILABLE",
      message: "The server could not start the request within 30 seconds. Please try again.",
      retryable: true,
    });
    await expectScope("My sessions", 0);
    await page.clock.fastForward(30_001);
    await gateway.waitForRequest("sessions.list", { match: { ownerId: "alex" } });
  } else if (scenario === "profileless") {
    await gateway.rejectDeferred("users.self", {
      code: "FORBIDDEN",
      message: "No authenticated profile",
    });
    await expectScope("All owners", 2);
    expect(await gateway.getRequests("users.prefs.set")).toEqual([]);
    const instanceId = await evaluateControlUiContext(
      page,
      (context) => context.gateway.snapshot.client?.instanceId,
    );
    expect(instanceId).toBeTruthy();
    const user = { id: "alex", identity: { type: "profile", id: "alex" }, name: "Alex" };
    await gateway.emitGatewayEvent("presence", { presence: [{ instanceId, user }] });
  } else {
    await gateway.resolveDeferred("users.self");
    await expectScope("My sessions", 1);
    // The next visit remembers Alex for this credential while users.self is still pending.
    await page.reload();
    await gateway.waitForRequest("users.self");
    // The live list, not the cached boot sidebar, must apply the remembered profile.
    await expect
      .poll(() => sidebar.locator("aside.sidebar").getAttribute("data-snapshot-state"))
      .toBe("live");
    await expectScope("My sessions", 1);
    expect(await sidebar.locator(".sidebar-session-content").getAttribute("aria-busy")).toBeNull();
    await gateway.waitForRequest("sessions.list", { match: { ownerId: "alex" } });
  }
  await expectScope("My sessions", 1);
  expect(await rows.first().getAttribute("data-session-key")).toBe(mine);
  if (scenario !== "profileless") {
    // Another owner's session never rendered, not even for one frame.
    expect(await rowsSeen()).toEqual([mine]);
  }
  expect(await gateway.getRequests("users.prefs.set")).toEqual([]);
}

suite.define(() => {
  it.each([
    ["retries a temporary profile lookup failure without ever displaying All owners", "retry"],
    [
      "shows All owners only after a confirmed profileless response and restores My sessions after identification",
      "profileless",
    ],
    ["shows only the remembered profile's sessions while users.self is pending", "remembered"],
  ] as const)("%s", (_name, scenario) =>
    suite.withPage({ viewport: { width: 1280, height: 800 }, locale: "en-US" }, (options) =>
      checkIdentityScope(options, scenario),
    ),
  );
});
