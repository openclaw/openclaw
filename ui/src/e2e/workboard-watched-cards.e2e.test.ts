import { WORKBOARD_STATUSES, type WorkboardCard } from "@openclaw/workboard-contract";
import { expect, it } from "vitest";
import type { MockGatewayControls } from "../test-helpers/control-ui-e2e-contract.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { workboardUi } from "../test-helpers/control-ui-workboard-fixture.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Workboard watched cards" });
const sessionKey = "agent:main:watched-cards";
const board = { id: "default", total: 1, active: 1, archived: 0, byStatus: {} };

const watched = (overrides: Partial<WorkboardCard>): WorkboardCard => ({
  id: "watched-1",
  title: "Draft the launch notes",
  status: "running",
  priority: "normal",
  labels: [],
  position: 1_000,
  createdAt: 1,
  updatedAt: 2,
  agentId: "main",
  metadata: { automation: { boardId: board.id, wakeSessionKey: sessionKey } },
  ...overrides,
});

const linked = watched({
  id: "linked-1",
  title: "Run the migration",
  sessionKey,
  metadata: { automation: { boardId: board.id } },
});

let revision = 1;
async function publish(gateway: MockGatewayControls, cards: WorkboardCard[]) {
  const after = (await gateway.getRequests("workboard.cards.list", { sessionKey })).length;
  await gateway.setMethodResponse("workboard.cards.list", {
    cards: [linked, ...cards],
    boards: [board],
    statuses: WORKBOARD_STATUSES,
  });
  await gateway.emitGatewayEvent("plugin.workboard.changed", {
    epoch: "watched-e2e",
    revision: ++revision,
  });
  await gateway.waitForRequest("workboard.cards.list", { match: { sessionKey }, after });
}

suite.define(() => {
  it("pins watched cards above the composer only while there is something to watch", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await installNativePluginMockGateway(page, {
          ...workboardUi,
          sessionKey,
          methodResponses: {
            "workboard.boards.list": { boards: [board] },
            "workboard.cards.list": { cards: [], boards: [board], statuses: WORKBOARD_STATUSES },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const textarea = page.locator(".agent-chat__composer-combobox textarea");
        await textarea.waitFor();
        await gateway.waitForRequest("workboard.cards.list", { match: { sessionKey } });
        const pin = page.locator('[data-test-id="workboard-watched-cards"]');
        expect(await pin.count()).toBe(0);
        expect(await page.locator(".chat-footer__context").isVisible()).toBe(false);
        expect(await gateway.getRequests("workboard.cards.list", { sessionKey })).toHaveLength(1);

        await publish(gateway, [watched({})]);
        await pin.waitFor();
        const chip = page.locator(".workboard-session-chip");
        await expect.poll(() => chip.textContent()).toContain("Run the migration");
        expect(await pin.textContent()).not.toContain("Run the migration");
        expect(
          await pin.evaluate((element) => Boolean(element.closest(".chat-footer__context"))),
        ).toBe(true);
        const [pinBox, inputBox] = await Promise.all([pin.boundingBox(), textarea.boundingBox()]);
        expect(pinBox!.y + pinBox!.height).toBeLessThanOrEqual(inputBox!.y);
        expect(await gateway.getRequests("workboard.cards.list", { sessionKey })).toHaveLength(2);
        const toggle = pin.locator(".workboard-watched-pin__toggle");
        const status = pin.locator(".workboard-watched-pin__status");
        expect(await status.textContent()).toBe("Running");
        expect(await pin.locator(".workboard-watched-pin__title").textContent()).toBe(
          "Draft the launch notes",
        );
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
        await toggle.click();
        await expect.poll(() => toggle.getAttribute("aria-expanded")).toBe("true");
        await pin.locator(".workboard-watched-pin__row").waitFor();
        await toggle.click();
        await expect.poll(() => pin.locator(".workboard-watched-pin__list").count()).toBe(0);

        await publish(gateway, [watched({ status: "review", updatedAt: 3 })]);
        await expect.poll(() => status.textContent()).toBe("Review");
        expect(await pin.getAttribute("data-tone")).toBe("attention");
        const completedAt = Date.now();
        await publish(gateway, [watched({ status: "done", completedAt, updatedAt: completedAt })]);
        await expect.poll(() => status.textContent()).toBe("Done");
        const dismiss = pin.getByRole("button", { name: "Dismiss Draft the launch notes" });
        await dismiss.click();
        await expect.poll(() => pin.count()).toBe(0);
        await expect.poll(() => page.locator(".chat-footer__context").isVisible()).toBe(false);
        expect(await chip.textContent()).toContain("Run the migration");
      },
    );
  });
});
