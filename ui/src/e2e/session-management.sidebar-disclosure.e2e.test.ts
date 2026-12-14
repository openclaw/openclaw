import { expect, it } from "vitest";
import { pauseVirtualClock } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import { holdModuleResponse } from "./control-ui-e2e-suite.test-support.ts";
import * as ui from "./session-management.compact.test-support.ts";
import * as support from "./session-management.test-support.ts";

const suite = support.createSessionManagementE2eSuite();
const parentKey = "agent:main:loop-parent";
const peerKey = "agent:main:loop-peer";
const firstKey = "agent:main:loop-child";
const nextKey = "agent:main:loop-next-child";
const baseTime = Date.parse("2026-11-01T12:00:00Z");
const childScope = { spawnedBy: parentKey };
const parent = sessionRow(parentKey, "Release loop", baseTime, { childSessions: [firstKey] });
const peer = sessionRow(peerKey, "Review loop", baseTime - 1_000);
const child = sessionRow(firstKey, "Check release notes", baseTime - 2_000, childScope);
const nextChild = sessionRow(nextKey, "Check package metadata", baseTime - 3_000, childScope);

suite.define(() => {
  it("finishes loading children after a same-build asset outage", () =>
    ui.withSessionPage(
      suite,
      async (page) => {
        const pageModule = controlUiE2eBuiltModuleRequest(
          "ui/src/lib/sessions/paged-session-rows.ts",
        );
        let failures = 0;
        await page.route(
          pageModule,
          async (route) => {
            failures++;
            await route.abort("connectionrefused");
          },
          { times: 1 },
        );
        const gateway = await support.installMockGateway(page, {
          sessionKey: peerKey,
          sessions: [parent, peer, child, nextChild],
          methodResponses: {
            "sessions.list": {
              cases: [
                {
                  match: { ...childScope, offset: 1 },
                  response: support.sessionsListResponse([nextChild], { offset: 1, totalCount: 2 }),
                },
                {
                  match: childScope,
                  response: support.sessionsListResponse([child], {
                    hasMore: true,
                    nextOffset: 1,
                    totalCount: 2,
                  }),
                },
                {
                  response: support.sessionsListResponse([
                    { ...parent, childSessions: [firstKey, nextKey] },
                    peer,
                  ]),
                },
              ],
            },
          },
        });
        await page.goto(support.controlUiSessionUrl(suite.server.baseUrl, peerKey));
        const toggle = page.locator(`[data-child-session-toggle="${parentKey}"]`);
        await toggle.click();
        await expect.poll(() => failures).toBe(1);
        await expect
          .poll(
            async () =>
              (await gateway.getRequests("sessions.list", { ...childScope, offset: 1 })).length,
          )
          .toBe(1);
        await ui.sessionRows(page)(nextKey).waitFor({ state: "visible" });
        expect(await toggle.getAttribute("aria-expanded")).toBe("true");
      },
      { serviceWorkers: "block" },
    ));

  it("does not restore the previous chat's auto-opened branch for a different chat", () =>
    ui.withSessionPage(
      suite,
      async (page) => {
        const gateway = await support.installMockGateway(page, {
          sessionKey: firstKey,
          sessions: [parent, peer, child],
          heldMethods: ["connect"],
          authMethod: "token",
          authMode: "token",
          presenceUsers: [
            { id: "profile-a", self: true, identity: { type: "profile", id: "profile-a" } },
          ],
          methodResponses: {
            "sessions.list": {
              cases: [
                { match: childScope, response: support.sessionsListResponse([child]) },
                { response: support.sessionsListResponse([parent, peer]) },
              ],
            },
          },
        });
        const sidebar = page.locator("aside.sidebar");
        const toggle = sidebar.locator(`[data-child-session-toggle="${parentKey}"]`);
        const childRow = ui.sessionRows(sidebar)(firstKey);
        await page.goto(
          support.controlUiSessionUrl(suite.server.baseUrl, firstKey) + "#token=test-token",
        );
        await gateway.waitForRequest("connect");
        await gateway.resolveDeferred("connect");
        await childRow.waitFor();
        await sidebar.and(page.locator('[data-snapshot-saved="true"]')).waitFor();

        await page.reload();
        await gateway.waitForRequest("connect");
        await sidebar.and(page.locator('[data-snapshot-state="cached"]')).waitFor();
        await childRow.waitFor();
        await gateway.resolveDeferred("connect");
        await sidebar.and(page.locator('[data-snapshot-state="live"]')).waitFor();

        const route = await holdModuleResponse(
          page,
          controlUiE2eBuiltModuleRequest("ui/src/pages/chat/route-loader.ts"),
        );
        try {
          await page.goto(support.controlUiSessionUrl(suite.server.baseUrl, peerKey), {
            waitUntil: "domcontentloaded",
          });
          await route.request;
          await gateway.waitForRequest("connect");
          await sidebar.and(page.locator('[data-snapshot-state="cached"]')).waitFor();
          await toggle.waitFor();
          await support.captureUiProof(suite, page, "sidebar-disclosure-reload.png");
          expect(await toggle.getAttribute("aria-expanded")).toBe("false");
          expect(await childRow.count()).toBe(0);
        } finally {
          route.release();
        }
        await gateway.resolveDeferred("connect");
        await sidebar.and(page.locator('[data-snapshot-state="live"]')).waitFor();
        await ui.sessionRows(sidebar)(peerKey).locator('[aria-current="page"]').waitFor();
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
      },
      { colorScheme: "dark", serviceWorkers: "block" },
    ));

  it("keeps a background parent collapsed when its child list changes", () =>
    ui.withSessionPage(
      suite,
      async (page) => {
        const gateway = await support.installMockGateway(page, {
          sessionKey: peerKey,
          sessions: [parent, peer, child, nextChild],
          methodResponses: {
            "sessions.list": {
              cases: [
                { match: childScope, response: support.sessionsListResponse([child]) },
                { response: support.sessionsListResponse([parent, peer]) },
              ],
            },
          },
        });
        await page.goto(support.controlUiSessionUrl(suite.server.baseUrl, peerKey));
        const toggle = page.locator(`[data-child-session-toggle="${parentKey}"]`);
        const rows = ui.sessionRows(page);
        await toggle.click();
        await rows(firstKey).waitFor({ state: "visible" });
        await toggle.click();
        await rows(firstKey).waitFor({ state: "hidden" });

        await page.clock.install();
        await pauseVirtualClock(page);
        await gateway.setMethodResponse("sessions.list", {
          cases: [
            { match: childScope, response: support.sessionsListResponse([child, nextChild]) },
            {
              response: support.sessionsListResponse([
                { ...parent, childSessions: [firstKey, nextKey] },
                peer,
              ]),
            },
          ],
        });
        await gateway.emitGatewayEvent("sessions.changed", {
          reason: "create",
          sessionKey: nextKey,
          ...childScope,
        });
        await page.clock.runFor(5_001);
        await page.clock.resume();
        await expect.poll(() => toggle.getAttribute("aria-label")).toMatch(/2 child sessions/);
        await support.captureUiProof(suite, page, "child-disclosure-after-event.png");
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
        expect(await rows(firstKey).count()).toBe(0);
        await toggle.click();
        await rows(nextKey).waitFor({ state: "visible" });
      },
      { colorScheme: "dark" },
    ));
});
