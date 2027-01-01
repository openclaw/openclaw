import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import type { ControlUiMockGatewayScenario } from "../test-helpers/control-ui-e2e.ts";
import {
  controlUiSessionUrl,
  createChatFlowE2eSuite,
  installMockGateway,
  reconnectPastUnrelatedReceipt,
  requireRecord,
  requireString,
} from "./chat-flow.test-support.ts";
import { expectCount } from "./sidebar-assertions.test-support.ts";

const suite = createChatFlowE2eSuite();
const pageOptions = {
  viewport: { width: 1280, height: 900 },
  locale: "en-US",
  colorScheme: "dark",
  serviceWorkers: "block",
} as const;

async function openOutbox(
  page: Page,
  scenario: ControlUiMockGatewayScenario & { sessionKey: string },
) {
  const gateway = await installMockGateway(page, scenario);
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, scenario.sessionKey));
  const composer = page.locator(".agent-chat__composer-combobox textarea");
  await composer.waitFor();
  return { gateway, composer };
}

function outboxSession(key: string, displayName: string) {
  return { key, displayName, kind: "direct" as const };
}

async function expectReservedInbox(page: Page) {
  await expectCount(page.locator(".sidebar-issues-button:enabled"), 0);
  expect(await page.locator(".sidebar-issues-button").count()).toBe(1);
  expect(await page.locator(".sidebar-issues-button__count").count()).toBe(0);
}

async function expectCompactRow(incident: Locator) {
  const geometry = await incident.locator(".sidebar-outbox-row").evaluate((element) => {
    const row = element.getBoundingClientRect();
    const content = element
      .querySelector(".sidebar-issues-panel__content")!
      .getBoundingClientRect();
    const action = element.querySelector("a")!.getBoundingClientRect();
    const meta = element.querySelector(".sidebar-outbox-row__meta")!.getBoundingClientRect();
    const title = element.querySelector(".sidebar-issues-panel__entity")!;
    const context = element.querySelector(".sidebar-issues-panel__state")!;
    const offline = element.querySelector(".sidebar-outbox-row__offline");
    const contextText = document.createRange();
    contextText.selectNodeContents(context);
    return {
      height: row.height,
      fits: element.scrollWidth <= element.clientWidth,
      actionFits: action.right <= row.right && action.left >= content.right,
      metaHeight: meta.height,
      titleFits:
        title.scrollWidth <= title.clientWidth && title.scrollHeight <= title.clientHeight + 1,
      offlineGap:
        offline && context.scrollWidth <= context.clientWidth
          ? offline.getBoundingClientRect().left - contextText.getBoundingClientRect().right
          : null,
    };
  });
  expect(geometry.height).toBeGreaterThanOrEqual(56);
  expect(geometry.height).toBeLessThanOrEqual(96);
  expect(geometry).toMatchObject({ titleFits: true, fits: true, actionFits: true });
  if (geometry.offlineGap !== null) {
    expect(geometry.offlineGap).toBeGreaterThanOrEqual(0);
    expect(geometry.offlineGap).toBeLessThanOrEqual(16);
  }
  expect(geometry.metaHeight).toBeLessThan(26);
  expect(await incident.locator("p, .sidebar-issues-panel__actions").count()).toBe(0);
}

suite.define(() => {
  it("reviews a rejected submission through System without sending or deleting its draft", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const sessionKey = "agent:main:release-notes";
      const { gateway, composer } = await openOutbox(page, {
        sessionKey,
        sessions: [{ key: sessionKey, derivedTitle: "Release notes", kind: "direct" }],
      });
      await gateway.deferNext("chat.send");
      await composer.fill("Please review the release notes before publishing.");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await gateway.waitForRequest("chat.send");
      await gateway.rejectDeferred("chat.send", {
        code: "INVALID_REQUEST",
        message: "Synthetic delivery rejection",
      });
      const delivery = page.locator('.chat-send-status[data-send-state="failed"]');
      await delivery.getByText("Not sent", { exact: true }).waitFor();

      await page.locator(".sidebar-issues-button").click();
      await page.locator("#sidebar-issues-tab-system").click();
      const incident = page.locator('[data-attention-kind="outbox"]');
      await incident.getByText("Couldn’t send your message.", { exact: true }).waitFor();
      if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
        const frame = await takeControlUiScreenshotFrame(page, page.locator(".shell"), [incident], {
          animations: "disabled",
          elements: [incident.locator(".sidebar-issues-panel__state")],
        });
        await writeFile(path.join(suite.artifactDir, "outbox-conversation.png"), frame.png);
        await writeFile(
          path.join(suite.artifactDir, "outbox-conversation-bounds.json"),
          JSON.stringify(frame.elements[0]!.bounds),
        );
      }
      expect(await incident.textContent()).toContain("Release notes");
      expect(await incident.textContent()).not.toContain(
        "Please review the release notes before publishing.",
      );
      expect(await incident.getByRole("button").count()).toBe(0);
      expect(await page.locator(".sidebar-footer-bar").textContent()).not.toContain("in outbox");
      await expectCompactRow(incident);
      await gateway.setOnline(false);
      await incident.locator(".sidebar-outbox-row__offline").waitFor();
      await expectCompactRow(incident);
      await page.locator(".sidebar-shell__connection .gateway-status--reconnecting").waitFor();
      expect(
        await page
          .locator('[data-attention-kind="scopeUpgrade"], [data-attention-kind="updateAvailable"]')
          .count(),
      ).toBe(0);
      await incident.getByRole("link", { name: "Review in chat" }).click();
      await delivery.waitFor();
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      await expectReservedInbox(page);
      await delivery.getByRole("button", { name: "Discard", exact: true }).click();
      await delivery.waitFor({ state: "detached" });
      await expectReservedInbox(page);
      expect(await gateway.getRequests("chat.abort")).toHaveLength(0);
      expect(await gateway.getRequests("sessions.abort")).toHaveLength(0);
      await gateway.setOnline(true);
      await composer.fill("An ordinary queued follow-up stays in chat.");
      await gateway.setOnline(false);
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await page.locator(".chat-queue__item").waitFor();
      await page
        .locator(".sidebar-shell__connection .gateway-status")
        .getByText("Reconnecting · 1 queued", { exact: true })
        .waitFor();
      expect(
        await page
          .locator(".sidebar-shell__connection .gateway-status")
          .getByRole("button")
          .count(),
      ).toBe(0);
      await expectReservedInbox(page);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
    });
  });
  it("keeps long-label recovery rows compact at 320px", async () => {
    const width = 320;
    await suite.withPage({ ...pageOptions, reducedMotion: "reduce" }, async ({ page }) => {
      const sessionKey = "agent:main:long-title";
      const { gateway, composer } = await openOutbox(page, {
        sessionKey,
        sessions: [
          outboxSession(
            sessionKey,
            "Release planning and documentation review for the upcoming milestone with a deliberately long conversation title",
          ),
        ],
      });
      for (const number of [1, 2]) {
        const after = (await gateway.getRequests("chat.send")).length;
        await gateway.deferNext("chat.send");
        await composer.fill(`Review draft ${number}`);
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await gateway.waitForRequest("chat.send", { after });
        await gateway.rejectDeferred("chat.send", {
          code: "INVALID_REQUEST",
          message: "Synthetic delivery rejection",
        });
        await expectCount(page.locator('.chat-send-status[data-send-state="failed"]'), number);
      }
      await page.setViewportSize({ width, height: 900 });
      await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
      await page.locator(".sidebar-issues-button:visible").click();
      await page.locator("#sidebar-issues-tab-system").click();
      const incidents = page.locator('[data-attention-kind="outbox"]');
      expect(await incidents.locator(".sidebar-issues-panel__entity").allTextContents()).toEqual([
        "Couldn’t send 2 messages.",
      ]);
      for (const incident of await incidents.all()) {
        await expectCompactRow(incident);
        expect(
          await incident
            .locator(".sidebar-issues-panel__state")
            .evaluate((element) => element.scrollWidth > element.clientWidth),
        ).toBe(true);
      }
      await page.mouse.move(0, 0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(2);
    });
  });
  it("keeps pending sends out of System until a matching receipt retires them", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const sessionKey = "agent:main:late-custody";
      const sessionId = "late-custody-conversation";
      const { gateway, composer } = await openOutbox(page, {
        sessionKey,
        sessions: [{ key: sessionKey, sessionId, kind: "direct" }],
        heldMethods: ["chat.send"],
      });
      const message = "Reconcile this pending input";
      await composer.fill(message);
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      const first = await gateway.waitForRequest("chat.send");
      expect(first.params).toMatchObject({ sessionKey, sessionId, message });
      const runId = requireString(requireRecord(first.params).idempotencyKey, "submission id");
      await gateway.setOnline(false);
      const pending = page.locator('.chat-send-status[data-send-state="waiting-reconnect"]');
      await pending.getByText("Waiting for reconnect", { exact: true }).waitFor();
      await expectReservedInbox(page);
      const match = { sessionKey, limit: 1, inputRunIds: [runId] };
      await reconnectPastUnrelatedReceipt(gateway, match, "another-session", runId);
      const inputReceipts = [{ runId, state: "pending", queued: true }];
      await pending.getByText("Restoring…", { exact: true }).waitFor();
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      await expectCount(page.locator(".sidebar-issues-button__count"), 0);
      await page.locator(".sidebar-issues-button").click();
      await page.locator("#sidebar-issues-tab-system").click();
      await expectCount(page.locator('[data-attention-kind="outbox"]'), 0);
      await page.keyboard.press("Escape");
      await gateway.resolveDeferred("chat.history", { sessionId, inputReceipts }, { match });
      await expect
        .poll(() =>
          page.evaluate(
            (id) =>
              Object.entries(sessionStorage).some(
                ([key, value]) =>
                  key.startsWith("openclaw.control.chatComposer.") && value.includes(id),
              ),
            runId,
          ),
        )
        .toBe(false);
      expect(await page.locator(".chat-send-status").count()).toBe(0);
      await expectCount(page.locator(".sidebar-issues-button:enabled"), 1);
      await expectCount(page.locator(".sidebar-issues-button__count"), 0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
    });
  });
});
