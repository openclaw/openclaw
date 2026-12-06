import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { createControlUiMockBootstrapConfig } from "../test-helpers/control-ui-e2e.ts";
import {
  chatMessage,
  createChatFlowE2eSuite,
  exactButton,
  installMockGateway,
} from "./chat-flow.test-support.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";

const suite = createChatFlowE2eSuite();

suite.define(() => {
  it("keeps a saved reaction without an empty assistant row", async () => {
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        viewport: { width: 1000, height: 680 },
        colorScheme: "dark",
      },
      async ({ page }) => {
        const sessionKey = "agent:main:main";
        const sessionId = "reaction-only-session";
        const messageId = "release-checklist";
        const runId = "reaction-only";
        const toolCallId = "react-to-checklist";
        const args = { action: "react", emoji: "👍", final: true };
        const prompt =
          "The release checklist is ready. Just give me a thumbs-up when you've seen it.";
        await page.route("**/control-ui-config.json", (route) =>
          route.fulfill({
            json: { ...createControlUiMockBootstrapConfig(), chatBubblesEnabled: true },
          }),
        );
        await installMockGateway(page, {
          sessionKey,
          sessions: [{ key: sessionKey, sessionId, kind: "group" }],
          historyMessages: [
            chatMessage("user", prompt, {
              timestamp: 1_782_000_000_000,
              __openclaw: { id: messageId, seq: 1, runId, senderName: "Avery" },
            }),
            {
              role: "assistant",
              timestamp: 1_782_000_000_010,
              runId,
              content: [{ type: "toolCall", id: toolCallId, name: "message", arguments: args }],
              activity: [
                {
                  kind: "tool",
                  itemId: "tool:react-to-checklist",
                  toolCallId,
                  name: "message",
                  title: "React to message",
                  phase: "end",
                  status: "completed",
                  hideFromChannelProgress: true,
                },
              ],
            },
          ],
          sessionReactions: {
            [sessionKey]: {
              [messageId]: [
                { emoji: "👍", count: 1, identities: [{ id: "agent:main", label: "Assistant" }] },
              ],
            },
          },
        });
        await page.goto(suite.server.baseUrl + "chat");
        const reaction = page
          .locator(".chat-group.user", { hasText: prompt })
          .locator(`.chat-message-reactions[data-message-id="${messageId}"]`)
          .getByRole("button", { name: "👍 Assistant", exact: true });
        await reaction.waitFor();
        expect(await page.locator(".chat-group.assistant").count()).toBe(0);
      },
    );
  });

  it.each([560, 1024])("keeps earlier own actions reachable by touch at %ipx", async (width) => {
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        viewport: { width, height: 900 },
        hasTouch: true,
        isMobile: true,
      },
      async ({ page }) => {
        await installMockGateway(page, {
          sessionKey: "agent:main:main",
          historyMessages: ["First note.", "Second note."].map((text, index) =>
            chatMessage("user", text, { __openclaw: { id: "touch-" + index, seq: index + 1 } }),
          ),
        });
        await page.goto(suite.server.baseUrl + "chat");
        await page.locator(".chat-bubble").filter({ hasText: "First note." }).tap();
        const earlier = page.locator('[data-message-actions-for="msg:id:touch-0:0"]');
        await earlier.getByRole("button", { name: "Reply to message", exact: true }).click();
        await expect
          .poll(() => page.locator(".chat-reply-preview__text").textContent())
          .toBe("First note.");
      },
    );
  });

  it("paints saved reactions with cached messages and reconciles changes made while away", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const sessionKey = "agent:main:main";
      const sessionId = "cached-reaction-session";
      const messageId = "cached-prompt";
      const prompt = "This message keeps its reactions across reload.";
      const saved = [{ emoji: "👍", count: 1, identities: [{ id: "peer", label: "Peer" }] }];
      const gateway = await installMockGateway(page, {
        sessionKey,
        authMethod: "trusted-proxy",
        authMode: "trusted-proxy",
        subscriptionInitialHistory: false,
        sessions: [
          {
            key: sessionKey,
            sessionId,
            kind: "direct",
            visibility: "shared",
            sharingRole: "owner",
          },
        ],
        heldMethods: ["chat.startup", "session.reactions.list"],
        historyMessages: [chatMessage("user", prompt, { __openclaw: { id: messageId, seq: 1 } })],
        sessionReactions: { [sessionKey]: { [messageId]: saved } },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await gateway.waitForRequest("chat.startup");
      await gateway.resolveDeferred("chat.startup");
      await gateway.waitForRequest("session.reactions.list");
      await gateway.resolveDeferred("session.reactions.list");
      const message = page.locator(".chat-group.user", { hasText: prompt });
      const reactions = page.locator(`.chat-message-reactions[data-message-id="${messageId}"]`);
      await reactions.getByRole("button", { name: "👍 Peer", exact: true }).waitFor();
      await page.evaluate(async () => {
        const pane = document.querySelector(".chat-pane-cache__pane--active");
        await Reflect.get(pane!, "sessionSnapshotStore").flush();
      });
      await page.reload();
      await message.waitFor();
      // Both authoritative reads are held: the message and its tab must share the saved paint.
      expect(await reactions.getByRole("button", { name: "👍 Peer", exact: true }).count()).toBe(1);
      await gateway.waitForRequest("session.reactions.list");
      await gateway.resolveDeferred("session.reactions.list", { sessionId, reactions: {} });
      await reactions.waitFor({ state: "detached" });
      await gateway.resolveDeferred("chat.startup");
      await message.waitFor();
      expect(await reactions.count()).toBe(0);
    });
  });

  it("keeps message actions scoped while toggling reactions and receiving a peer reaction", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const sessionKey = "agent:main:main";
      const sessionId = "reaction-session";
      const messageId = "riley-prompt";
      const prompt = "Keep the launch checklist short.";
      const identity = { type: "profile", id: "profile-avery" } as const;
      const gateway = await installMockGateway(page, {
        sessionKey,
        authMethod: "trusted-proxy",
        authMode: "trusted-proxy",
        presenceUsers: [{ self: true, id: identity.id, identity, name: "Avery" }],
        sessions: [{ key: sessionKey, sessionId, visibility: "shared", sharingRole: "owner" }],
        historyMessages: [
          ...["First own note.", "Second own note.", "Last own note."].map((text, index) =>
            chatMessage("user", text, {
              timestamp: 1700000000000 + index * 60_000,
              __openclaw: {
                id: `own-note-${index}`,
                seq: index + 1,
                senderName: "Avery",
                senderId: identity.id,
                senderIdentity: identity,
              },
            }),
          ),
          ...["First checklist note.", prompt, "Last checklist note."].map((text, index) =>
            chatMessage("user", text, {
              timestamp: 1700000300000 + index * 60_000,
              __openclaw: {
                id: index === 1 ? messageId : `riley-note-${index}`,
                seq: index + 4,
                senderName: "Riley",
                senderId: "profile-riley",
                senderIdentity: { type: "profile", id: "profile-riley" },
              },
            }),
          ),
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const message = page.locator(".chat-group.user", { hasText: prompt });
      const reactions = page.locator(`.chat-message-reactions[data-message-id="${messageId}"]`);
      const tab = reactions.locator(".chat-reaction-tab");
      const summary = () => tab.getAttribute("aria-label");
      await message.locator(".chat-bubble").filter({ hasText: prompt }).hover();
      const visibleMetadata = (group: Locator = message) =>
        group.evaluate((element) => ({
          actions: [...element.querySelectorAll("[data-message-actions-for]")]
            .filter((row) =>
              [...row.querySelectorAll("button")].some((button) =>
                button.checkVisibility({ checkOpacity: true }),
              ),
            )
            .map((row) => row.getAttribute("data-message-actions-for")),
          times: [...element.querySelectorAll("time")]
            .filter((time) => time.checkVisibility({ checkOpacity: true }))
            .map((time) => time.getAttribute("datetime")),
        }));
      const middleMetadata = {
        actions: [`msg:id:${messageId}:0`],
        times: [new Date(1700000360000).toISOString()],
      };
      await expect.poll(() => visibleMetadata()).toEqual(middleMetadata);

      const ownedActions = message.locator(`[data-message-actions-for="msg:id:${messageId}:0"]`);
      await ownedActions.getByRole("button", { name: "Copy as markdown", exact: true }).focus();
      await page.mouse.move(0, 0);
      await expect.poll(() => visibleMetadata()).toEqual(middleMetadata);
      await message.locator(".chat-bubble").filter({ hasText: "Last checklist note." }).hover();
      await page.locator("textarea").first().focus();
      await expect
        .poll(() => visibleMetadata())
        .toEqual({
          actions: ["msg:id:riley-note-2:0"],
          times: [new Date(1700000420000).toISOString()],
        });

      const desktopViewport = page.viewportSize()!;
      await page.setViewportSize({ width: 560, height: 1000 });
      await page.mouse.move(0, 0);
      await expect
        .poll(() =>
          message.locator(".chat-sender-name.person-activity-link").evaluateAll((names) =>
            names.map((name) => {
              const box = name.getBoundingClientRect();
              return name.contains(
                document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
              );
            }),
          ),
        )
        .toEqual([false, false, true]);
      const ownGroup = page.locator(".chat-group.user", { hasText: "First own note." });
      await ownGroup.locator(".chat-bubble").filter({ hasText: "First own note." }).hover();
      await expect
        .poll(async () => (await visibleMetadata(ownGroup)).actions)
        .toEqual(["msg:id:own-note-0:0"]);
      await ownGroup
        .locator('[data-message-actions-for="msg:id:own-note-0:0"]')
        .getByRole("button", { name: "Copy as markdown", exact: true })
        .focus();
      await page.mouse.move(0, 0);
      await expect
        .poll(async () => (await visibleMetadata(ownGroup)).actions)
        .toEqual(["msg:id:own-note-0:0"]);
      await page.setViewportSize(desktopViewport);
      await message.locator(".chat-bubble").filter({ hasText: prompt }).hover();
      // The hover row keeps its picker; once reacted, the bubble's tab opens one too.
      const footerPicker = ownedActions.locator(".chat-reaction-action");
      const tabPicker = reactions.locator("openclaw-message-reaction-picker");
      // Each picker owns its popover; an unscoped lookup can match a sibling
      // popover that is still animating closed.
      const pick = async (picker: Locator, name: string) => {
        await picker.locator(".trigger").click();
        await exactButton(picker.locator(".chat-reaction-picker"), name).click();
      };
      const expectSet = async (after: number, fields: Record<string, unknown>) =>
        expect(
          (await gateway.waitForRequest("session.reactions.set", { after })).params,
        ).toMatchObject({ messageId, ...fields });
      const setReaction = "session.reactions.set";
      await gateway.deferNext(setReaction);
      await pick(footerPicker, "🎉");
      await expectSet(0, { sessionKey, emoji: "🎉", remove: false });
      await expect.poll(summary).toBe("🎉 You");
      await tab.click();
      expect(
        await tabPicker.getByRole("button", { name: "🎉 1" }).getAttribute("aria-pressed"),
      ).toBe("true");
      await page.keyboard.press("Escape");
      await gateway.rejectDeferred(setReaction, { message: "Reaction was not saved." });
      await reactions.waitFor({ state: "detached" });
      await page.getByText("Reaction was not saved.", { exact: false }).first().waitFor();
      await message.locator(".chat-bubble").filter({ hasText: prompt }).hover();
      await pick(footerPicker, "🎉");
      await expectSet(1, { emoji: "🎉" });
      await expect.poll(summary).toBe("🎉 You");
      // A lone reaction shows no number, and the tab hangs off the message's own bubble.
      expect(await tab.textContent()).toBe("🎉");
      expect(await reactions.evaluate((element) => element.parentElement?.dataset.messageId)).toBe(
        `msg:id:${messageId}:0`,
      );
      expect(await footerPicker.count()).toBe(1);

      await pick(tabPicker, "More…");
      // A complete emoji applies on input, so the OS picker needs no extra keystroke.
      await tabPicker.getByRole("searchbox", { name: "Search emoji…", exact: true }).fill("🦞");
      await expectSet(2, { emoji: "🦞" });
      await expect.poll(summary).toBe("🎉 You; 🦞 You");
      expect(await tab.textContent()).toBe("🎉🦞");
      // The opened tab lists the existing reactions; pressing one's own removes it.
      await expect
        .poll(() => tabPicker.locator(".chat-reaction-picker").getAttribute("data-phase"))
        .toBe("hidden");
      await gateway.deferNext(setReaction);
      await tab.click();
      await tabPicker
        .locator('.chat-reaction-chip[aria-pressed="true"][aria-label="🦞 1"]')
        .click();
      await expectSet(3, { emoji: "🦞", remove: true });
      await expect.poll(summary).toBe("🎉 You");
      await gateway.resolveDeferred(setReaction);
      await expect.poll(summary).toBe("🎉 You");

      const listRequests = (await gateway.getRequests("session.reactions.list")).length;
      await gateway.emitGatewayEvent("session.reaction", {
        sessionKey,
        sessionId,
        agentId: "main",
        messageId,
        emoji: "👀",
        action: "added",
        actor: { type: "human", id: "profile-riley", label: "Riley" },
        reactions: [
          { emoji: "👍", count: 1, identities: [{ id: "agent:main", label: "Assistant" }] },
          { emoji: "🎉", count: 1, identities: [{ id: "profile-avery", label: "Avery" }] },
          {
            emoji: "👀",
            count: 2,
            identities: [
              { id: "profile-avery", label: "Avery" },
              { id: "profile-riley", label: "Riley" },
            ],
          },
        ],
      });
      await expect.poll(summary).toBe("👀 You, Riley; 👍 Assistant; 🎉 You");
      // Avery counts once across both emoji, and the assistant doesn't count as a person.
      expect(await tab.textContent()).toBe("👀👍🎉2");
      // Hovering the tab names who reacted.
      const who = reactions.locator(".chat-reaction-who");
      expect(await who.isVisible()).toBe(false);
      await tab.hover();
      await expect.poll(() => who.isVisible()).toBe(true);
      expect(await who.textContent()).toBe("👀You, Riley👍Assistant🎉You");
      expect(await gateway.getRequests("session.reactions.list")).toHaveLength(listRequests);

      await page.getByRole("textbox", { name: "Chat composer" }).focus();
      await ownGroup.locator(".chat-bubble").filter({ hasText: "Last own note." }).hover();
      const finalReply = ownGroup.locator(":scope > .chat-group-footer .chat-reply-btn");
      const replyBounds = await finalReply.boundingBox();
      await finalReply.hover();
      expect(await finalReply.boundingBox()).toEqual(replyBounds);
      // An open picker keeps its row revealed, so moving into it cannot carry it sideways.
      const ownPicker = ownGroup.locator(":scope > .chat-group-footer .chat-reaction-action");
      await ownPicker.locator(".trigger").click();
      const palette = ownPicker.locator('.chat-reaction-picker[data-phase="open"]');
      const opened = (await palette.boundingBox())!;
      await page.mouse.move(opened.x + opened.width / 2, opened.y + opened.height / 2, {
        steps: 8,
      });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      expect((await palette.boundingBox())?.x).toBe(opened.x);
      await page.keyboard.press("Escape");
      await palette.waitFor({ state: "detached" });
      await finalReply.click();
      const replyPreview = page.locator(".chat-reply-preview");
      await expect
        .poll(() => replyPreview.locator(".chat-reply-preview__text").textContent())
        .toBe("Last own note.");
      await replyPreview.getByRole("button", { name: "Cancel reply" }).click();
      await page.getByRole("textbox", { name: "Chat composer" }).focus();
      await page.mouse.move(0, 0);
      await message.getByRole("link", { name: "Riley", exact: true }).click();
      await expect.poll(() => new URL(page.url()).pathname).toBe("/activity/profile-riley");
    });
  });
});
