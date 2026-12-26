import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  controlUiSessionPath,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { chatMessage } from "./chat-flow.test-support.ts";
import { seedChatSettings } from "./chat-layout-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI chat switch timing",
  startServerBeforeBrowser: true,
});
const INTERACTIONS = "diagnostics.prometheus.controlUi.interactions";
const [first, second, third] = [
  "agent:main:timing-a",
  "agent:main:timing-b",
  "agent:main:timing-c",
] as const;
const text = { [first]: "First chat.", [second]: "Second chat.", [third]: "Third chat." };

async function openChats(page: Page, split = false) {
  if (split) {
    await seedChatSettings(page, suite.server.baseUrl, {
      chatSplitLayout: {
        activePaneId: "p1",
        columns: [first, second].map((sessionKey, index) => ({
          id: `c${index + 1}`,
          paneWeights: [1],
          panes: [{ id: `p${index + 1}`, sessionKey }],
        })),
        columnWeights: [0.5, 0.5],
      },
    });
  }
  const rows = Object.fromEntries(
    [first, second, third].map((key) => [key, createControlUiSessionRow(key, text[key], 1)]),
  );
  const gateway = await installMockGateway(page, {
    sessionKey: first,
    subscriptionInitialHistory: false,
    featureMethods: [...defaultControlUiFeatureMethods, INTERACTIONS],
    methodResponses: { [INTERACTIONS]: { accepted: 1 } },
    sessions: Object.values(rows),
    sessionTranscripts: Object.fromEntries(
      Object.entries(text).map(([key, value]) => [key, { messages: [chatMessage("user", value)] }]),
    ),
  });
  const bubbles = page.locator('openclaw-chat-pane[aria-hidden="false"] .chat-bubble');
  const click = (key: string) =>
    page.locator(`.sidebar-recent-session[data-session-key="${key}"] a`).click();
  const shown = (message: string) => bubbles.getByText(message, { exact: true }).waitFor();
  const historyReads = async (key: string) =>
    (await gateway.getRequests("chat.history", { sessionKey: key })).length;
  const switches = async () => {
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await gateway.waitForRequest(INTERACTIONS);
    return (await gateway.getRequests(INTERACTIONS))
      .flatMap(
        ({ params }) =>
          (
            params as {
              samples: { interaction: string; outcome: string; durationMs: number }[];
            }
          ).samples,
      )
      .filter(({ interaction }) => interaction === "switch_session");
  };
  await page.goto(new URL(controlUiSessionPath(first), suite.server.baseUrl).href);
  await shown(text[first]);
  return { click, gateway, historyReads, rows, shown, switches };
}

suite.define(() => {
  it("stops timing when a kept chat is shown without a load", async () => {
    await suite.withPage({ viewport: { height: 900, width: 1440 } }, async ({ page }) => {
      const { click, gateway, historyReads, shown, switches } = await openChats(page);
      await click(second);
      await shown(text[second]);
      const before = await historyReads(first);
      await click(first);
      await shown(text[first]);
      const readingMs = 2_000;
      await page.waitForTimeout(readingMs);
      expect(await historyReads(first)).toBe(before);
      await gateway.emitGatewayEvent("sessions.changed", {
        sessionKey: first,
        agentId: "main",
        reason: "branch-switch",
      });
      await expect.poll(() => historyReads(first)).toBeGreaterThan(before);
      await page.waitForTimeout(100);

      const samples = await switches();
      expect(samples.map(({ outcome }) => outcome)).toEqual(["ok", "ok"]);
      expect(samples[1]?.durationMs).toBeLessThan(readingMs);
    });
  });

  it("stops timing when another split pane is selected", async () => {
    await suite.withPage({ viewport: { height: 900, width: 1440 } }, async ({ page }) => {
      const { shown, switches } = await openChats(page, true);
      await shown(text[second]);
      await page.locator(".chat-split-view__cell").nth(1).locator("textarea").click();
      await expect.poll(() => new URL(page.url()).pathname).toBe(controlUiSessionPath(second));
      await page.waitForTimeout(500);

      expect((await switches()).map(({ outcome }) => outcome)).toEqual(["ok"]);
    });
  });

  it.each([
    { returns: false, outcomes: ["ok"] },
    { returns: true, outcomes: ["ok", "ok"] },
  ])("drops a split pane left before its load is drawn, returns: $returns", async (scenario) => {
    await suite.withPage({ viewport: { height: 900, width: 1440 } }, async ({ page }) => {
      const { gateway, shown, switches } = await openChats(page, true);
      await shown(text[second]);
      const select = async (pane: number, key: string) => {
        await page.locator(".chat-split-view__cell").nth(pane).locator("textarea").click();
        await expect.poll(() => new URL(page.url()).pathname).toBe(controlUiSessionPath(key));
        await page.waitForTimeout(100);
      };
      const scope = { match: { sessionKey: second } };
      await gateway.deferNext("chat.history", scope.match);
      await gateway.emitGatewayEvent("sessions.changed", {
        sessionKey: second,
        agentId: "main",
        reason: "branch-switch",
      });
      await gateway.waitForRequest("chat.history", scope);
      await select(1, second);
      const awayMs = 1_000;
      await page.waitForTimeout(awayMs);
      await select(0, first);
      if (scenario.returns) {
        await select(1, second);
      }
      await gateway.resolveDeferred("chat.history", undefined, scope);
      await page.waitForTimeout(200);

      const samples = await switches();
      expect(samples.map(({ outcome }) => outcome)).toEqual(scenario.outcomes);
      expect(samples.at(-1)?.durationMs).toBeLessThan(awayMs);
    });
  });

  it.each([
    { failed: "before", code: "INVALID_REQUEST", outcome: "error" },
    { failed: "after", code: "GATEWAY_TIMEOUT", outcome: "timeout" },
  ])("records $outcome for a kept chat whose load failed $failed the switch", async (scenario) => {
    await suite.withPage({ viewport: { height: 900, width: 1440 } }, async ({ page }) => {
      const { click, gateway, historyReads, shown, switches } = await openChats(page);
      await click(second);
      await shown(text[second]);
      const scope = { match: { sessionKey: first } };
      await gateway.deferNext("chat.history", scope.match);
      await gateway.emitGatewayEvent("sessions.changed", {
        sessionKey: first,
        agentId: "main",
        reason: "branch-switch",
      });
      await gateway.waitForRequest("chat.history", scope);
      const reads = await historyReads(first);
      const message = "History is not available.";
      const fail = () =>
        gateway.rejectDeferred("chat.history", { code: scenario.code, message }, scope);
      if (scenario.failed === "before") {
        await fail();
        await click(first);
      } else {
        await click(first);
        await shown(text[first]);
        await fail();
      }
      await page
        .locator('openclaw-chat-pane[aria-hidden="false"]')
        .getByText(message)
        .first()
        .waitFor();
      const readingMs = 2_000;
      await page.waitForTimeout(readingMs);
      expect(await historyReads(first)).toBe(reads);

      const samples = await switches();
      expect(samples.map(({ outcome }) => outcome)).toEqual(["ok", scenario.outcome]);
      expect(samples[1]?.durationMs).toBeLessThan(readingMs);
    });
  });

  it.each([
    { started: "by the switch", background: false },
    { started: "before the switch", background: true },
  ])("times a kept chat until a load started $started is drawn", async ({ background }) => {
    await suite.withPage({ viewport: { height: 900, width: 1440 } }, async ({ page }) => {
      const { click, gateway, rows, shown, switches } = await openChats(page);
      await click(second);
      await shown(text[second]);
      const finished = { ...rows[first]!, lastRunId: "finished-while-away", updatedAt: 2 };
      const answer = "Finished while away.";
      await gateway.setSessionRow(finished);
      await gateway.setMethodResponse("chat.history", {
        sessionId: finished.sessionId,
        sessionInfo: finished,
        messages: [chatMessage("user", text[first]), chatMessage("assistant", answer)],
      });
      const scope = { match: { sessionKey: first } };
      await gateway.deferNext("chat.history", scope.match);
      await gateway.emitGatewayEvent("sessions.changed", {
        sessionKey: first,
        agentId: "main",
        session: finished,
        ...(background ? { reason: "branch-switch" } : { phase: "end", ts: Date.now() }),
      });
      if (background) {
        await gateway.waitForRequest("chat.history", scope);
      }
      await click(first);
      await gateway.waitForRequest("chat.history", scope);
      const loadMs = 1_000;
      await page.waitForTimeout(loadMs);
      await gateway.resolveDeferred("chat.history", undefined, scope);
      await shown(answer);
      await page.waitForTimeout(100);

      const samples = await switches();
      expect(samples.map(({ outcome }) => outcome)).toEqual(["ok", "ok"]);
      expect(samples[1]?.durationMs).toBeGreaterThanOrEqual(loadMs);
    });
  });

  it("records nothing for a chat left before it loads", async () => {
    await suite.withPage({ viewport: { height: 900, width: 1440 } }, async ({ page }) => {
      const { click, gateway, shown, switches } = await openChats(page);
      const scope = { match: { sessionKey: second } };
      await gateway.deferNext("chat.startup", scope.match);
      await click(second);
      await gateway.waitForRequest("chat.startup", scope);
      await click(third);
      await shown(text[third]);
      await gateway.resolveDeferred("chat.startup", undefined, scope);
      await page.waitForTimeout(100);

      expect((await switches()).map(({ outcome }) => outcome)).toEqual(["ok"]);
    });
  });
});
