import { validateChatSendParams } from "@openclaw/gateway-protocol";
import type { BrowserContextOptions, Locator, Page } from "playwright";
import { assert, expect, it } from "vitest";
import { storedChatOutboxScopeKey } from "../lib/chat/outbox-store.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { waitForChatScrollIdle } from "./chat-flow.test-support.ts";
import { seedChatSettings, splitColumns } from "./chat-layout-fixtures.test-support.ts";
import { selectTextAndReleasePointer } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { catalog, pluginModule } from "./native-plugin-ui.test-support.ts";
import { pollText, pollValue, pollCount } from "./new-session-page.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI selected text destinations" });
const selectedText = "Review the deployment checklist.";
const quotedSelection = "> Review the deployment checklist\\.";
const draft = "Please explain the next step.";
const viewports = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

function controls(page: Page) {
  const editor = commentEditor(page);
  return {
    page,
    editor,
    comment: editor.getByRole("textbox"),
    composer: page.locator(".agent-chat__composer-shell textarea"),
    preview: page.getByRole("region", { name: "Comments", exact: true }),
    pendingChip: page.locator(".chat-attachments-preview .chat-selection-annotations__chip"),
    toolbar: page.getByRole("toolbar", { name: "Selection actions" }),
  };
}
function withPage(
  run: (ui: ReturnType<typeof controls>) => Promise<void>,
  options: BrowserContextOptions = {},
) {
  return suite.withPage(
    { viewport: viewports[0], locale: "en-US", reducedMotion: "reduce", ...options },
    ({ page }) => run(controls(page)),
  );
}
async function submitComment(comment: Locator, text: string, action = "Save comment") {
  await comment.fill(text);
  await button(commentEditor(comment.page()), action).click();
}
function verticalGap(popup: { y: number; height: number }, pin: { y: number; height: number }) {
  return Math.min(Math.abs(popup.y + popup.height - pin.y), Math.abs(popup.y - pin.y - pin.height));
}
async function expectPreview(preview: Locator, text: string) {
  await preview.waitFor({ state: "visible" });
  await pollText(preview).toContain(text);
}
type Gateway = Awaited<ReturnType<typeof installMockGateway>>;
async function sentMessage(gateway: Gateway) {
  return (await gateway.waitForRequest("chat.send")).params as {
    message: string;
    idempotencyKey: string;
    attachments?: unknown[];
  };
}
async function openSelection(
  page: Page,
  options: Parameters<typeof installMockGateway>[1] = {},
  passage = selectedText,
) {
  const gateway = await installMockGateway(page, {
    historyMessages: [{ role: "assistant", content: passage }],
    ...options,
  });
  await page.goto(suite.server.baseUrl + "chat");
  return gateway;
}

function button(scope: Page | Locator, name: string) {
  return scope.getByRole("button", { name, exact: true });
}
function selectedSource(page: Page, passage = selectedText) {
  return page.locator(".chat-bubble .chat-text p:not(blockquote p)").filter({ hasText: passage });
}
function commentEditor(page: Page) {
  return page.getByRole("dialog", { name: "Comment", exact: true });
}
async function addComment(page: Page, comment: string, passage = selectedText) {
  await selectText(selectedSource(page, passage));
  await button(page.getByRole("toolbar", { name: "Selection actions" }), "Add to chat").click();
  await commentEditor(page).getByRole("textbox").fill(comment);
  await commentEditor(page).getByRole("textbox").press("Enter");
}
async function selectText(text: Locator) {
  await waitForChatScrollIdle(text.page());
  await text.scrollIntoViewIfNeeded();
  await waitForChatScrollIdle(text.page());
  await selectTextAndReleasePointer(text);
}

suite.define(() => {
  it.each(viewports)(
    "sends the quote and comment once in Side chat at $width px",
    async (viewport) => {
      await withPage(
        async ({ page, composer, comment, toolbar }) => {
          const gateway = await openSelection(page, { attachmentMaxBytes: 1 });
          await composer.fill(draft);
          await selectText(selectedSource(page));
          await button(toolbar, "Ask in side chat").click();
          const question = "Check the rollback steps. " + "More detail. ".repeat(40).trim();
          await comment.fill(question);
          await comment.press("Enter");
          const create = await gateway.waitForRequest("sessions.create");
          expect(create.params).toMatchObject({
            surface: "side-chat",
            fork: true,
            parentSessionKey: expect.any(String),
            message: `${quotedSelection}\n\n${question}`,
          });
          const child = page.getByRole("textbox", { name: "Chat composer", exact: true }).last();
          await expect.poll(() => child.inputValue()).toBe("");
          if (viewport.width > 1000) {
            expect(await composer.first().inputValue()).toBe(draft);
          }
          expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        },
        { viewport },
      );
    },
  );

  it.each(viewports)(
    "focuses the Side chat composer below the unsent quote at $width px",
    async (viewport) => {
      await withPage(
        async ({ page, composer, comment, toolbar }) => {
          const gateway = await openSelection(page);
          await composer.fill(draft);
          await selectText(selectedSource(page));
          await button(toolbar, "Ask in side chat").click();
          if (viewport.width < 1000) {
            await comment.fill("   ");
          }
          await comment.press("Enter");
          expect((await gateway.waitForRequest("sessions.create")).params).not.toHaveProperty(
            "message",
          );
          const child = page.getByRole("textbox", { name: "Chat composer", exact: true }).last();
          await expect.poll(() => child.inputValue()).toBe(`${quotedSelection}\n\n`);
          await page.keyboard.type("Who owns this?");
          await expect.poll(() => child.inputValue()).toBe(`${quotedSelection}\n\nWho owns this?`);
          if (viewport.width > 1000) {
            expect(await composer.first().inputValue()).toBe(draft);
          }
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        },
        { viewport },
      );
    },
  );

  it("keeps the selection editor open when a fork is refused", async () => {
    await withPage(async ({ page, composer, comment, toolbar }) => {
      const gateway = await openSelection(page);
      await composer.fill(draft);
      await selectText(selectedSource(page));
      await button(toolbar, "Ask in side chat").click();
      await gateway.deferNext("sessions.create");
      const question = "What are our rollback options?";
      await submitComment(comment, question, "Send message");
      await gateway.waitForRequest("sessions.create");
      await gateway.rejectDeferred("sessions.create", { message: "Parent is no longer available" });
      await page.getByText("Parent is no longer available", { exact: false }).first().waitFor();
      await expect.poll(() => comment.isEditable()).toBe(true);
      expect(await comment.inputValue()).toBe(question);
      expect(await composer.inputValue()).toBe(draft);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("reveals draft and sent comments by touch before and after reload", async () => {
    await withPage(
      async ({ page, composer, editor, comment, preview, pendingChip }) => {
        const sent = page.locator(".chat-bubble").filter({ has: page.locator("blockquote") });
        const sentQuote = sent.locator("blockquote").filter({ hasText: selectedText });
        const gateway = await openSelection(page);
        const source = selectedSource(page);
        await source.waitFor({ state: "visible" });
        await selectText(source);
        await button(page, "Add to chat").tap();
        await comment.fill("Check the rollback steps. 🦞");
        await button(editor, "Save comment").tap();
        await pendingChip.tap();
        await expect.poll(() => preview.isVisible()).toBe(true);
        const clear = button(page, "Remove all comments");
        expect(await clear.evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
        await composer.tap();
        await expect.poll(() => preview.isVisible()).toBe(false);
        await button(page, "Send message").tap();
        const request = await gateway.waitForRequest("chat.send");
        const params = request.params as { idempotencyKey: string; message: string };
        expect(params.message).toBe(`${quotedSelection}\n\nCheck the rollback steps. 🦞`);
        await gateway.emitChatFinal({
          runId: params.idempotencyKey,
          text: "Selected passage received.",
        });
        await page.reload();
        await sentQuote.waitFor({ state: "visible" });
        await pollText(sent).toContain("Check the rollback steps. 🦞");
        await selectText(source);
        await button(page, "Add to chat").tap();
        await comment.fill("Remove only this pending comment.");
        await button(editor, "Save comment").tap();
        await button(pendingChip, "Remove all comments").tap();
        await pendingChip.waitFor({ state: "detached" });
        expect(await sentQuote.count()).toBe(1);
        await pollText(sent).toContain("Check the rollback steps. 🦞");
        expect(await sent.textContent()).not.toContain("Remove only this pending comment.");
      },
      { viewport: viewports[1], hasTouch: true, isMobile: true, reducedMotion: "no-preference" },
    );
  });

  it("restores staged annotations and sends ordered read-only comments", async () => {
    const viewport = viewports[1]!;
    await withPage(
      async ({ page, composer, editor, comment, toolbar, preview, pendingChip }) => {
        const gateway = await openSelection(page);
        await composer.waitFor({ state: "visible" });
        const text = selectedSource(page);
        const highlightedText = () =>
          page.evaluate(() =>
            Array.from(CSS.highlights.get("openclaw-comment") ?? [])
              .map((range) => (range instanceof Range ? range.toString() : ""))
              .join(""),
          );
        const chip = (count: number) =>
          pendingChip.filter({ hasText: count === 1 ? "1 comment" : `${count} comments` });
        const pin = (number: number) =>
          page.getByRole("button", { name: `Edit comment ${number}`, exact: true });
        const open = async () => {
          await selectText(text);
          await button(toolbar, "Add to chat").click();
          await editor.waitFor({ state: "visible" });
        };
        const bounded = async (locator: Locator) => {
          const bounds = await locator.boundingBox();
          expect(bounds).not.toBeNull();
          expect(bounds!.x).toBeGreaterThanOrEqual(0);
          expect(bounds!.y).toBeGreaterThanOrEqual(0);
          expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
          expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport.height);
        };

        await composer.fill(draft);
        await open();
        expect(await highlightedText()).toBe(selectedText);
        await comment.press("Escape");
        await expect.poll(highlightedText).toBe("");
        await open();
        await bounded(editor);
        await submitComment(comment, "Explain the rollback checks. 🦞");
        await pin(1).waitFor({ state: "visible" });
        await bounded(pin(1));
        expect(await highlightedText()).toBe("");
        expect(await composer.inputValue()).toBe(draft);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await waitForCommittedComposerDraft(
          page,
          `chat:v3:${storedChatOutboxScopeKey({ agentId: "main", sessionKey: "agent:main:main" })}`,
          draft,
          1,
          ["Explain the rollback checks. 🦞"],
        );
        await page.reload();
        await chip(1).waitFor({ state: "visible" });
        expect(await composer.inputValue()).toBe(draft);
        await chip(1).hover();
        await expectPreview(preview, "Explain the rollback checks. 🦞");
        await button(preview, "Edit comment 1").click();
        expect(await comment.inputValue()).toBe("Explain the rollback checks. 🦞");
        await comment.press("Escape");
        await composer.click();
        await open();
        await comment.press("Enter");
        await chip(2).waitFor({ state: "visible" });
        await button(page, "Send message").click();
        const params = await sentMessage(gateway);
        expect(params.message).toBe(
          `${quotedSelection}\n\nExplain the rollback checks. 🦞\n\n${quotedSelection}\n\n${draft}`,
        );
        expect(params.attachments ?? []).toHaveLength(0);
        await pollValue(composer).toBe("");
        expect(await chip(2).count()).toBe(0);
        expect(await pin(1).count()).toBe(0);
        await gateway.emitChatFinal({
          runId: params.idempotencyKey,
          text: "The checks are ready.",
        });
        const sent = page.locator(".chat-bubble").filter({ hasText: draft });
        const sentQuotes = sent.locator("blockquote").filter({ hasText: selectedText });
        await pollCount(sentQuotes).toBe(2);
        await pollText(sent).toContain("Explain the rollback checks. 🦞");
        await page.reload();
        await pollCount(sentQuotes).toBe(2);
        await pollText(sent).toContain("Explain the rollback checks. 🦞");
        expect(
          await page
            .locator(".chat-assistant-attachment-card__title")
            .filter({ hasText: "selection-comment.txt" })
            .count(),
        ).toBe(0);
      },
      { viewport, serviceWorkers: "block" },
    );
  });

  it("keeps comment pins and their editor anchored through scrolling and reflow", async () => {
    await withPage(async ({ page, editor, comment }) => {
      const passage =
        "Review the rollback checklist carefully before the deployment starts. Confirm every recovery step with the team.";
      const filler = Array.from(
        { length: 24 },
        (_, index) => `Deployment context paragraph ${index + 1}.`,
      ).join("\n\n");
      const sourceMarkdown = `**${passage}** This context is not selected.`;
      await openSelection(page, {}, `${filler}\n\n${sourceMarkdown}\n\n${filler}`);
      const text = selectedSource(page, passage);
      await waitForChatScrollIdle(page);
      await page.locator(".chat-thread").hover();
      await page.mouse.wheel(0, -32);
      await waitForChatScrollIdle(page);
      await selectText(text.locator("strong"));
      await button(page, "Add to chat").click();
      await submitComment(comment, "Keep this pin on its original passage.");
      const pin = button(page, "Edit comment 1");
      const aligned = async () => {
        await expect
          .poll(async () => {
            const lastLine = await text.evaluate((element) => {
              const last = [...element.querySelector("strong")!.getClientRects()].at(-1)!;
              const range = document.createRange();
              range.selectNodeContents(element);
              const right = Math.max(
                ...Array.from(range.getClientRects(), (rect) =>
                  rect.top < last.bottom && rect.bottom > last.top ? rect.right : 0,
                ),
              );
              return { top: last.top, height: last.height, right };
            });
            const marker = await pin.boundingBox();
            return marker && marker.x >= lastLine.right
              ? Math.abs(marker.y + marker.height / 2 - lastLine.top - lastLine.height / 2)
              : 1000;
          })
          .toBeLessThan(3);
      };
      await aligned();
      await pin.click();
      await page.locator(".chat-thread").evaluate((element) => (element.scrollTop += 100));
      await editor.waitFor({ state: "detached" });
      await text.scrollIntoViewIfNeeded();
      await aligned();
      await pin.click();
      await page.setViewportSize({ width: 390, height: viewports[0]!.height });
      await aligned();
      await expect
        .poll(async () => {
          const marker = await pin.boundingBox();
          const popup = await editor.boundingBox();
          return marker && popup ? verticalGap(popup, marker) : 1000;
        })
        .toBeLessThan(12);
      expect(await comment.inputValue()).toBe("Keep this pin on its original passage.");
      await comment.press("Escape");
    });
  });

  it.each([false, true])(
    "keeps retained comments usable after clearing history (replacement: %s)",
    async (replacement) => {
      await withPage(
        async ({ page, editor, comment, preview, composer: mainComposer }) => {
          const gateway = await installMockGateway(page, {
            historyMessages: [{ role: "assistant", content: selectedText }],
            featureMethods: [
              ...defaultControlUiFeatureMethods,
              "plugins.controlUi.list",
              "plugins.controlUi.report",
            ],
            methodResponses: {
              "plugins.controlUi.list": catalog("one"),
              "plugins.controlUi.report": { ok: true },
            },
          });
          await page.route("**/__openclaw__/plugins/control-ui/ui-fixture/*/index.js", (route) =>
            route.fulfill({
              status: 200,
              contentType: "text/javascript",
              body: pluginModule("one").replace(
                "let unregisterComposer = registerComposer();",
                replacement
                  ? 'let unregisterComposer = registerComposer(); host.ui.selectReplacement("composer", "composer");'
                  : "let unregisterComposer = registerComposer();",
              ),
            }),
          );
          await page.goto(`${suite.server.baseUrl}chat`);
          const composer = replacement
            ? page.getByRole("textbox", { name: "Fixture draft", exact: true })
            : mainComposer;
          await composer.fill(draft);
          expect(await mainComposer.count()).toBe(replacement ? 0 : 1);
          const pin = button(page, "Edit comment 1");
          const saveComment = async () => {
            await addComment(page, "Review before deployment.");
            await pin.waitFor({ state: "visible" });
          };
          await selectedSource(page).waitFor({ state: "visible" });
          await waitForChatScrollIdle(page);
          await saveComment();
          await saveComment();
          expect(await composer.inputValue()).toBe(draft);
          const send = replacement ? button(page, "Fixture send") : button(page, "Send message");
          await gateway.setHistoryMessages([]);
          await composer.fill("/clear");
          await send.click();
          await gateway.waitForRequest("sessions.reset");
          await selectedSource(page).waitFor({ state: "detached" });
          const chip = page.locator(".chat-selection-annotations__chip");
          const openedPreview = page.locator(
            '.chat-comment-preview .tooltip-surface[data-phase="open"]',
          );
          await chip.hover();
          await openedPreview.waitFor({ state: "visible" });
          expect(await preview.getByText(selectedText, { exact: true }).count()).toBe(2);
          await button(preview, "Edit comment 1").click();
          await comment.fill("Edited after history was cleared.");
          await button(editor, "Save").click();
          await chip.hover();
          await preview
            .getByText("Edited after history was cleared.", { exact: true })
            .waitFor({ state: "visible" });
          await openedPreview.waitFor({ state: "visible" });
          await button(preview, "Delete comment").first().click();
          await pollText(chip).toContain("1 comment");
          await composer.fill(draft);
          await send.click();
          const params = await sentMessage(gateway);
          expect(params.message).toBe(
            `${quotedSelection}\n\nReview before deployment.\n\n${draft}`,
          );
          expect(params.attachments ?? []).toHaveLength(0);
          await pollCount(pin).toBe(0);
        },
        { reducedMotion: "no-preference" },
      );
    },
  );

  it("quotes every line of formatted selection text in the message", async () => {
    await withPage(async ({ page }) => {
      const gateway = await openSelection(page, {}, "A  \nB");
      const paragraph = page.locator(".chat-bubble .chat-text p");
      await paragraph.waitFor({ state: "visible" });
      await selectText(paragraph);
      await button(page.getByRole("toolbar", { name: "Selection actions" }), "Add to chat").click();
      await button(commentEditor(page), "Save comment").click();
      await button(page, "Send message").click();
      const params = await sentMessage(gateway);
      expect(params.message).toBe("> A\n> B");
      expect(params.attachments ?? []).toHaveLength(0);
    });
  });

  it("adds a selection to docked or full-page Home and keeps the source draft", async () => {
    await withPage(async ({ page, toolbar }) => {
      const workKey = "agent:main:work-selection";
      const homeKey = "agent:main:main";
      const gateway = await installMockGateway(page, {
        sessionKey: workKey,
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "openclaw.chat",
          "openclaw.chat.history",
        ],
        sessions: [
          { key: workKey, label: "Deploy review", kind: "direct", updatedAt: 1_700_000_000_000 },
          {
            key: homeKey,
            label: "Home",
            kind: "direct",
            updatedAt: 1_700_000_000_000,
            visibility: "shared",
            sharingRole: "viewer",
          },
        ],
        historyMessages: [{ role: "assistant", content: selectedText }],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, workKey));
      const main = page.locator("#control-ui-main");
      const source = main
        .locator(".chat-bubble .chat-text p:not(blockquote p)")
        .filter({ hasText: selectedText });
      await source.waitFor({ state: "visible" });

      await selectText(source);
      await toolbar.waitFor({ state: "visible" });
      expect(await button(toolbar, "Ask in side chat").count()).toBe(1);
      expect(await button(toolbar, "Add to Home agent").count()).toBe(0);
      await page.keyboard.press("Escape");

      await page.locator(".sidebar-footer-bar__home .session-glyph__content").click();
      const panel = page.locator("openclaw-assistant-panel");
      const homeComposer = panel.locator(".agent-chat__composer-combobox textarea");
      await homeComposer.waitFor({ state: "visible" });

      await selectText(source);
      await toolbar.waitFor({ state: "visible" });
      expect(await button(toolbar, "Add to Home agent").count()).toBe(1);
      expect(await button(toolbar, "Ask in side chat").count()).toBe(0);
      await button(toolbar, "Add to Home agent").click();
      await toolbar.waitFor({ state: "detached" });

      const editor = commentEditor(page);
      const input = editor.getByRole("textbox");
      await input.press("Escape");
      const chip = panel.locator(".chat-selection-annotations__chip");
      expect(await chip.count()).toBe(0);
      const sourceComposer = main.locator(".agent-chat__composer-combobox textarea");
      await sourceComposer.fill(draft);
      await selectText(source);
      await button(toolbar, "Add to Home agent").click();
      await submitComment(input, "Which step is required?");
      await chip.waitFor({ state: "visible" });
      await expect
        .poll(() => homeComposer.evaluate((element) => document.activeElement === element))
        .toBe(true);
      expect(await main.locator(".chat-selection-annotations__chip").count()).toBe(0);
      expect(await sourceComposer.inputValue()).toBe(draft);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await chip.click();
      const preview = panel.getByRole("region", { name: "Comments", exact: true });
      await expectPreview(preview, "Which step is required?");
      await button(preview, "Edit comment 1").click();
      await submitComment(input, "Check this checklist item.", "Save");
      await homeComposer.fill("Report back here.");
      await homeComposer.press("Enter");
      const sent = await gateway.waitForRequest("chat.send");
      assert(validateChatSendParams(sent.params), "Expected a valid chat.send request");
      expect(sent.params).toMatchObject({
        sessionKey: homeKey,
        message: `${quotedSelection}\n\nCheck this checklist item.\n\nReport back here.`,
        workContext: { sessionKey: workKey, title: "Deploy review" },
      });
      expect(sent.params.workContext).not.toHaveProperty("selection");
      expect(sent.params.attachments ?? []).toHaveLength(0);
      expect(await sourceComposer.inputValue()).toBe(draft);

      await panel.getByText("Report back here.", { exact: true }).waitFor();
      expect(await panel.locator(".chat-context-attachment").count()).toBe(0);

      const homeSource = panel.locator(".chat-bubble .chat-text p").first();
      await homeSource.waitFor({ state: "visible" });
      await selectText(homeSource);
      await toolbar.waitFor({ state: "visible" });
      expect(await button(toolbar, "Ask in side chat").count()).toBe(1);
      expect(await button(toolbar, "Add to Home agent").count()).toBe(0);
      await page.keyboard.press("Escape");

      await homeComposer.fill("Home draft");
      await panel.getByRole("button", { name: "Close assistant sidebar", exact: true }).click();
      await selectText(source);
      await toolbar.waitFor({ state: "visible" });
      expect(await button(toolbar, "Ask in side chat").count()).toBe(1);
      expect(await button(toolbar, "Add to Home agent").count()).toBe(0);
      await page.keyboard.press("Escape");

      await page.setViewportSize({ width: 820, height: 1090 });
      await gateway.setOnline(false);
      await gateway.closeLatest(1001, "mock Gateway restart");
      await waitForControlUiGatewayReconnecting(page);
      await selectText(source);
      await button(toolbar, "Ask in side chat").waitFor();
      await button(toolbar, "Add to Home agent").click();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main" });
      const active = main.locator(".chat-pane-cache__pane--active");
      const composer = active.getByRole("textbox", { name: "Chat composer" });
      await active.locator(".chat-selection-annotations__chip").click();
      expect(await composer.inputValue()).toBe("Home draft");
      await active.getByRole("region", { name: "Comments" }).getByText(selectedText).waitFor();
      await gateway.setOnline(true);
      await waitForControlUiGatewayReady(page);
      expect(await composer.inputValue()).toBe("Home draft");
      expect(await active.locator(".chat-selection-annotations__chip").count()).toBe(1);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      await page.goBack();
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/work-selection" });
      expect(await composer.inputValue()).toBe(draft);
    });
  });

  it("attaches a quote to the selected agent’s Home in a saved global split", async () => {
    await withPage(async ({ page, toolbar }) => {
      await page.setViewportSize({ width: 820, height: 1090 });
      const key = "agent:research:work";
      const sessions = [{ key }, { key: "agent:research:main" }];
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns(sessions, 0),
      });
      await installMockGateway(page, {
        sessionKey: key,
        sessions,
        sessionScope: "global",
        defaultAgentId: "ops",
        assistantAgentId: "research",
        methodResponses: {
          "agents.list": {
            agents: [{ id: "ops" }, { id: "research" }],
            defaultId: "ops",
            mainKey: "main",
            scope: "global",
          },
        },
        historyMessages: [{ role: "assistant", content: selectedText }],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
      const active = page.locator(".chat-pane-cache__pane--active");
      await selectText(active.locator(selectedSource(page)));
      await button(toolbar, "Add to Home agent").click();
      await active.locator(".chat-selection-annotations__chip").waitFor();
      expect(await active.evaluate((pane) => Reflect.get(pane, "sessionKey"))).toBe(
        "agent:research:main",
      );
    });
  });

  it.each(["unused", "failed"])("quotes to Home when it is %s", async (status) => {
    await withPage(async ({ page, toolbar, pendingChip }) => {
      await page.setViewportSize({ width: 820, height: 1090 });
      const key = "agent:main:work-selection";
      const home = { sessionKey: "agent:main:main" };
      const work = { key, label: "Deploy review", sharingRole: "owner" };
      const failed = { key: home.sessionKey, sharingRole: "owner", placement: { state: "failed" } };
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        operatorScopes: ["operator.sessions.write"],
        subscriptionInitialHistory: false,
        sessions: status === "unused" ? [work] : [work, failed],
        historyMessages: [{ role: "assistant", content: selectedText }],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
      await selectText(selectedSource(page));
      if (status === "unused") {
        await gateway.deferNext("chat.startup", home);
      }
      await button(toolbar, "Add to Home agent").click();
      if (status === "unused") {
        await gateway.waitForRequest("chat.startup", { match: home });
        await gateway.resolveDeferred("chat.startup", { ...home, messages: [] }, { match: home });
        await pendingChip.waitFor();
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      } else {
        await page.getByText("Couldn’t add the quote to Home", { exact: false }).waitFor();
      }
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main" });
    });
  });

  it("starts a new session from the launcher with the selected excerpt attached", async () => {
    await withPage(async ({ page, composer, toolbar }) => {
      const gateway = await openSelection(page);
      await composer.fill(draft);
      await selectText(selectedSource(page));
      await toolbar.waitFor({ state: "visible" });
      await button(toolbar, "Ask in new session").click();
      const palette = page.locator("openclaw-command-palette");
      const input = palette.locator(".cmd-palette__input");
      await input.waitFor({ state: "visible" });
      const chip = palette.locator(".chat-selection-annotations__chip");
      await chip.click();
      await button(palette, "Delete comment").waitFor({ state: "visible" });
      expect(await palette.getByRole("button", { name: "Edit comment 1" }).count()).toBe(0);
      await input.fill("Summarize the risks.");
      await input.press("ControlOrMeta+Enter");
      const create = await gateway.waitForRequest("sessions.create");
      expect(create.params).toMatchObject({
        message: `${quotedSelection}\n\nFrom agent:main:main\n\nSummarize the risks.`,
      });
      expect(create.params).not.toHaveProperty("attachments");
      expect(await composer.inputValue()).toBe(draft);
    });
  });
});
