import type { Page } from "playwright";
import { expect, it } from "vitest";
import { UI_COMMAND_EVENT } from "../components/panel-toggle-contract.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
  type ControlUiMockGatewayScenario,
} from "../test-helpers/control-ui-e2e.ts";
import { waitForTranscriptScrollIdle } from "./chat-flow.test-support.ts";
import { seedChatSettings, splitColumns } from "./chat-layout-fixtures.test-support.ts";
import { selectTextAndReleasePointer } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { captureTopVisibleVirtualRow } from "./virtual-row-anchor.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Home sidebar beside split chats" });
const home = { key: "agent:main:main", kind: "direct", label: "Main session", updatedAt: 1 };
const work = { key: "agent:main:work", kind: "direct", label: "Release notes", updatedAt: 4 };
const other = { key: "agent:main:other", kind: "direct", label: "Website", updatedAt: 3 };
const third = { key: "agent:main:third", kind: "direct", label: "Support", updatedAt: 2 };
const sessions = [work, other, third, home];
const mainOnTerminal = {
  [home.key]: {
    columns: [
      {
        id: "side-panel-column",
        side: "right",
        panels: [
          { id: "terminal", slot: "terminal" },
          { id: "conversation", slot: "conversation" },
        ],
        activePanelId: "conversation",
        width: 480,
        height: 360,
      },
    ],
    mainPanelId: "terminal",
    open: false,
  },
};
const composerSelector = ".agent-chat__composer-combobox textarea";

function installGateway(page: Page, scenario: ControlUiMockGatewayScenario = {}) {
  return installMockGateway(page, {
    sessionKey: work.key,
    sessions,
    ...scenario,
    terminalEnabled: true,
    featureMethods: [...defaultControlUiFeatureMethods, "terminal.open"],
    sessionTranscripts: Object.fromEntries(
      sessions.map(({ key, label }) => [
        key,
        {
          messages: Array.from({ length: 40 }, (_, index) => ({
            role: index % 2 ? "assistant" : "user",
            content: `${label} ${index}. ${"Check the summary before publishing. ".repeat(6)}`,
            timestamp: index + 1,
          })),
        },
      ]),
    ),
  });
}

async function openWork(page: Page, scenario?: ControlUiMockGatewayScenario) {
  const gateway = await installGateway(page, scenario);
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, work.key));
  const cells = page.locator("openclaw-chat-page .chat-split-view__cell");
  const panel = page.locator("openclaw-assistant-panel");
  const homeButton = page.locator(".sidebar-footer-bar__home");
  await cells.first().locator(composerSelector).waitFor();
  await homeButton.click();
  await panel.locator(composerSelector).waitFor();
  return {
    cells,
    gateway,
    panel,
    homeButton,
    sheet: panel.locator(".assistant-panel"),
    select: async (index: number) => {
      const box = (await cells.nth(index).boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await expect.poll(() => cells.nth(index).getAttribute("aria-current")).toBe("true");
    },
    command: (command: object) =>
      page.evaluate(
        ([type, detail]) => {
          window.dispatchEvent(new CustomEvent(type, { detail, cancelable: true }));
        },
        [UI_COMMAND_EVENT, { command }] as const,
      ),
  };
}

suite.define(() => {
  it.each([
    { position: "left", rows: [other, work], main: 0 },
    { position: "right", rows: [work, other], main: 1 },
    { position: "middle", rows: [work, other, third], main: 1 },
  ])("keeps split chats still while Main is on the $position", async ({ rows, main }) => {
    await suite.withPage({ viewport: { width: 1720, height: 900 } }, async ({ page }) => {
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns(rows, rows.indexOf(work)),
      });
      const { cells, command, select, sheet } = await openWork(page);
      await select(main);
      await command({ kind: "navigate", sessionKey: home.key });
      await sheet.waitFor({ state: "hidden" });
      await cells.nth(main).getByText("Main session 39.").waitFor();

      const widths = await cells.first().evaluateHandle((cell) => {
        const seen: number[] = [];
        new ResizeObserver(() => seen.push(cell.getBoundingClientRect().width)).observe(cell);
        return seen;
      });
      for (const index of [...rows.keys(), ...rows.keys()]) {
        await select(index);
      }
      expect(await sheet.isVisible()).toBe(false);
      expect(await widths.jsonValue()).toHaveLength(1);

      await select(main);
      await command({ kind: "navigate", sessionKey: other.key });
      await sheet.waitFor();
    });
  });

  it("returns Home to the same place after its split chat closes", async () => {
    await suite.withPage({ viewport: { width: 1720, height: 900 } }, async ({ page }) => {
      const { cells, command, homeButton, panel, select, sheet } = await openWork(page);
      const draft = panel.locator(composerSelector);
      const thread = panel.locator(".chat-thread");
      const scrollTop = () => thread.evaluate((element) => element.scrollTop);
      await draft.fill("Home draft");
      await thread.hover();
      await waitForTranscriptScrollIdle(thread);
      const latest = await scrollTop();
      await page.mouse.wheel(0, -2000);
      await waitForTranscriptScrollIdle(thread);
      const readingPosition = await scrollTop();
      const readingAnchor = await captureTopVisibleVirtualRow(thread);
      expect(readingPosition).toBeGreaterThan(0);
      expect(readingPosition).toBeLessThan(latest);
      await draft.focus();

      await command({ kind: "split", direction: "right", sessionKey: home.key });
      await sheet.waitFor({ state: "hidden" });
      const mainDraft = cells.nth(1).locator(composerSelector);
      const mainFocused = () => mainDraft.evaluate((el) => el === document.activeElement);
      await expect.poll(mainFocused).toBe(true);
      expect(await mainDraft.inputValue()).toBe("Home draft");

      await select(0);
      await homeButton.click();
      await expect.poll(mainFocused).toBe(true);
      expect(await cells.nth(1).getAttribute("aria-current")).toBe("true");
      expect(await cells.first().getByText("Release notes 39.").isVisible()).toBe(true);

      await select(0);
      const workThread = cells.first().locator(".chat-thread");
      const passage = cells.first().getByText("Release notes 39.");
      await waitForTranscriptScrollIdle(workThread);
      await passage.scrollIntoViewIfNeeded();
      await waitForTranscriptScrollIdle(workThread);
      await selectTextAndReleasePointer(passage);
      await page
        .getByRole("toolbar", { name: "Selection actions" })
        .getByRole("button", { name: "Add to Home agent", exact: true })
        .click();
      await cells.nth(1).locator(".chat-selection-annotations__chip").waitFor();
      await expect.poll(mainFocused).toBe(true);
      expect(await cells.first().locator(".chat-selection-annotations__chip").count()).toBe(0);

      await select(0);
      await cells.nth(1).getByRole("button", { name: "Close pane", exact: true }).click();
      await sheet.waitFor();
      await expect.poll(() => draft.inputValue()).toBe("Home draft");
      await waitForTranscriptScrollIdle(thread);
      const restoredAnchor = await captureTopVisibleVirtualRow(thread);
      expect(restoredAnchor.key).toBe(readingAnchor.key);
      expect(Math.abs(restoredAnchor.viewportTop - readingAnchor.viewportTop)).toBeLessThanOrEqual(
        1,
      );
    });
  });

  it("keeps Home open while Terminal replaces Main in its split chat", async () => {
    await suite.withPage({ viewport: { width: 1720, height: 900 } }, async ({ page }) => {
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns([work, home], 0),
        sidebarSessionLayouts: mainOnTerminal,
      });
      const { cells, gateway, panel, select, sheet } = await openWork(page, {
        heldRequests: [{ method: "chat.startup", match: { sessionKey: home.key } }],
      });
      await cells.nth(1).locator('[data-panel-slot="terminal"][data-region="main"]').waitFor();
      const width = async () => (await cells.first().boundingBox())?.width;
      const before = await width();
      for (const index of [1, 0]) {
        await select(index);
        await panel.locator(composerSelector).waitFor();
        expect(await width()).toBe(before);
      }
      await gateway.resolveDeferred("chat.startup");
      await cells.nth(1).getByRole("button", { name: "Panels", exact: true }).click();
      await cells.nth(1).getByText("Main session 39.").waitFor();
      await sheet.waitFor({ state: "hidden" });
    });
  });

  it("restores Home beside a selected pane without a session", async () => {
    await suite.withPage({ viewport: { width: 1720, height: 900 } }, async ({ page }) => {
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns([{ key: "global" }, home], 0),
        sidebarSessionLayouts: mainOnTerminal,
      });
      await installGateway(page, { sessionKey: home.key, awaitInitialRoster: false });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, home.key));
      const cells = page.locator("openclaw-chat-page .chat-split-view__cell");
      const homeButton = page.locator(".sidebar-footer-bar__home");
      const panel = page.locator("openclaw-assistant-panel");
      const reply = panel.getByText("Main session 39.");
      await cells.nth(1).locator('[data-panel-slot="terminal"][data-region="main"]').waitFor();
      await homeButton.click();
      await reply.waitFor();
      await page.reload();
      await reply.waitFor();
      await expect.poll(() => cells.first().getAttribute("aria-current")).toBe("true");
      await page.setViewportSize({ width: 1050, height: 900 });
      await panel.locator(".assistant-panel").waitFor({ state: "hidden" });
      await page.setViewportSize({ width: 1720, height: 900 });
      await reply.waitFor();

      await cells.nth(1).getByRole("button", { name: "Panels", exact: true }).click();
      await panel.locator(".assistant-panel").waitFor({ state: "hidden" });
    });
  });

  it("fills a selected pane without a session with Home when Main is already open", async () => {
    await suite.withPage({ viewport: { width: 1720, height: 900 } }, async ({ page }) => {
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns([work, { key: "global" }, home], 0),
      });
      await installGateway(page);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, work.key));
      const cells = page.locator("openclaw-chat-page .chat-split-view__cell");
      await cells.nth(2).getByText("Main session 39.").waitFor();
      await cells.nth(1).getByText("Choose a session", { exact: true }).click();
      await expect.poll(() => cells.nth(1).getAttribute("aria-current")).toBe("true");
      await page.locator(".sidebar-footer-bar__home").click();
      await cells.nth(1).getByText("Main session 39.").waitFor();
      expect(await cells.first().getByText("Release notes 39.").isVisible()).toBe(true);
    });
  });

  it("opens saved Home beside the choices for a short link when the saved split has Main", async () => {
    await suite.withPage({ viewport: { width: 1720, height: 900 } }, async ({ page }) => {
      const thread = (id: string, label: string) => ({
        ...other,
        key: `agent:main:thread:${id}`,
        sessionId: id,
        label,
      });
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns([work, home], 0),
      });
      await installGateway(page, {
        awaitInitialRoster: false,
        sessions: [
          ...sessions,
          thread("12345678-aaaa-4000-8000-000000000001", "First draft"),
          thread("12345678-bbbb-4000-8000-000000000002", "Second draft"),
        ],
      });
      const panel = page.locator("openclaw-assistant-panel");
      await page.goto(`${suite.server.baseUrl}sessions`);
      await page.locator(".sidebar-footer-bar__home").click();
      await panel.getByText("Main session 39.").waitFor();
      await page.goto(`${suite.server.baseUrl}chat/main/12345678`);
      await page.getByRole("heading", { name: "Choose a session", exact: true }).waitFor();
      await panel.getByText("Main session 39.").waitFor();
    });
  });

  it("keeps the plugin dock and its context while its chat is in an unfocused split pane", async () => {
    await suite.withPage({ viewport: { width: 1720, height: 900 } }, async ({ page }) => {
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns([work, other], 0),
      });
      const { cells, panel } = await openWork(page);
      const openDock = (params: {
        context?: { page: string; title: string };
        focusComposer?: boolean;
      }) =>
        evaluateControlUiContext(
          page,
          (context, session) => context.assistantDock.openSession(session, {}),
          { sessionKey: other.key, agentId: "main", label: "Website", ...params },
        );
      await openDock({});
      await panel
        .locator(".assistant-panel-context summary", { hasText: "Release notes" })
        .waitFor();
      const draft = cells.first().locator(composerSelector);
      await draft.fill("Still typing");
      const focused = (input: typeof draft) =>
        input.evaluate((element) => element === document.activeElement);
      for (const focusComposer of [false, true]) {
        await openDock({
          context: { page: "proof", title: `Card ${focusComposer}` },
          focusComposer,
        });
        await panel
          .locator(".chat-attachment-thumb", { hasText: `Card ${focusComposer}` })
          .waitFor();
        await expect.poll(() => focused(draft)).toBe(!focusComposer);
        if (focusComposer) {
          await expect.poll(() => focused(panel.locator(composerSelector))).toBe(true);
        } else {
          await draft.blur();
        }
      }
      expect(await draft.inputValue()).toBe("Still typing");
    });
  });
});
