import type { BoardSnapshot } from "@openclaw/gateway-protocol";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createBoardWidget } from "../lib/board/widget.test-support.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { sessionsListResponse } from "./session-management.test-support.ts";

const suite = createControlUiE2eSuite({ name: "dashboard header control" });
const sessionKey = "agent:main:dashboard:7c1f0a52-5d0e-4a8e-9f2a-3b6c1d2e4f80";
const owner = { type: "human", id: "owner", label: "Owner" };

function board(withWidget: boolean): BoardSnapshot {
  return {
    sessionKey,
    revision: 1,
    tabs: withWidget ? [{ tabId: "main", title: "Overview", position: 0, chatDock: "right" }] : [],
    widgets: withWidget
      ? [createBoardWidget({ name: "release-status", title: "Release status" })]
      : [],
  };
}

async function openSession(page: Page, withWidget: boolean) {
  const gateway = await installMockGateway(page, {
    sessionKey,
    featureMethods: [
      "board.get",
      "board.update",
      "chat.metadata",
      "chat.startup",
      "session.visibility.set",
      "session.members.listEvidence",
    ],
    operatorScopes: ["operator.read", "operator.write"],
    methodResponses: {
      "board.get": board(withWidget),
      "sessions.list": sessionsListResponse([
        sessionRow(sessionKey, "Release review", Date.now(), {
          sharingRole: "owner",
          visibility: "shared",
        }),
      ]),
      "session.members.listEvidence": {
        sessionKey,
        owner,
        members: [],
        identities: [owner],
        permissions: [],
        role: "owner",
        allowedVisibilities: ["shared", "read-only", "suggest", "draft"],
      },
    },
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  await gateway.waitForRequest("board.get");
  await page.locator(".chat-pane__sharing-trigger").filter({ visible: true }).waitFor();
  return gateway;
}

suite.define(() => {
  it("shows a pinned dashboard from the header and keeps its options there", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, colorScheme: "dark", serviceWorkers: "block" },
      async ({ page }) => {
        await openSession(page, true);
        const actions = page.locator(".chat-pane__actions").filter({ visible: true });
        const show = actions.getByRole("button", { name: "Show dashboard", exact: true });
        await show.waitFor();
        // The control sits immediately before Share and matches its height.
        expect(
          await show.evaluate((button) => {
            const sharing = button.nextElementSibling;
            const share = sharing?.querySelector(".chat-pane__sharing-trigger");
            return {
              beforeShare: sharing?.classList.contains("chat-pane__sharing-menu") ?? false,
              sameHeight: share?.getBoundingClientRect().height === button.offsetHeight,
            };
          }),
        ).toEqual({ beforeShare: true, sameHeight: true });

        await show.click();
        await page.locator(".board-session-surface").filter({ visible: true }).waitFor();
        const options = actions.getByRole("button", { name: "Dashboard options", exact: true });
        await options.waitFor();
        await expect.poll(() => show.count()).toBe(0);
        // The surface no longer reserves its own controls row.
        expect(await page.locator(".board-session-surface .chat-dashboard-menu").count()).toBe(0);

        await options.click();
        await page
          .getByRole("menu", { name: "Dashboard options", exact: true })
          .getByRole("menuitem", { name: /^Swap / })
          .waitFor();
      },
    );
  });

  it("leaves the header alone when the session has no dashboard", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, colorScheme: "light", serviceWorkers: "block" },
      async ({ page }) => {
        await openSession(page, false);
        const actions = page.locator(".chat-pane__actions").filter({ visible: true });
        expect(await actions.locator(".chat-dashboard-menu__trigger").count()).toBe(0);
      },
    );
  });
});
