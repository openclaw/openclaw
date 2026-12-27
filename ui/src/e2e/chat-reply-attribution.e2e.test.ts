import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { subagentCompletionMessage } from "../../../src/shared/subagent-completion.js";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  chatThreadDistanceFromBottom,
  openAiAuthor,
  visibleChatBubbleTexts,
  waitForChatScrollIdle,
} from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Reply attribution" });
const sessionKey = "agent:main:reply-attribution";
function participant(id: string, senderName: string) {
  return { senderId: id, senderName, senderIdentity: { type: "profile" as const, id } };
}
const self = participant("alice", "Alice Chen");
const peer = participant("jordan", "Jordan Lee");
function message(
  id: string,
  role: string,
  content: string,
  metadata: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  return { role, content, __openclaw: { id, ...metadata }, ...extra };
}
function sequence<T extends { __openclaw: object }>(messages: T[]) {
  return messages.map((entry, index) =>
    Object.assign(entry, {
      timestamp: 1_800_000_000_000 + index * 1000,
      __openclaw: Object.assign({}, entry["__openclaw"], { seq: index + 1 }),
    }),
  );
}
const history = sequence([
  message("agent-source", "assistant", "Review the release checklist before sharing it."),
  message("self-reply", "user", "OK", { ...self, replyToId: "agent-source" }),
  message("peer-first", "user", "The desktop controls work.", peer),
  message("peer-reply", "user", "The checklist is ready.", { ...peer, replyToId: "self-reply" }),
  message("peer-last", "user", "I checked the mobile controls too.", peer),
  message("answer-one", "assistant", "The first answer."),
  message("answer-two", "assistant", "The second answer."),
]);
async function preparePage(
  page: Page,
  key: string,
  historyMessages: unknown[],
  theme: string,
  includePeer = false,
) {
  await installMockGateway(page, {
    sessionKey: key,
    historyMessages,
    presenceUsers: (includePeer ? [self, peer] : [self]).map((person, index) => ({
      id: person.senderId,
      name: person.senderName,
      identity: person.senderIdentity,
      self: index === 0,
    })),
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
  await page.evaluate(async (value) => {
    document.documentElement.dataset.theme = value;
    document.documentElement.dataset.themeMode = value;
    await document.fonts.ready;
  }, theme);
}
const viewports = [
  { width: 1440, height: 1000, touch: false, theme: "light" },
  { width: 390, height: 1000, touch: true, theme: "dark" },
  { width: 820, height: 1180, touch: true, theme: "light" },
];
const replyButton = (root: Page | Locator, name: string) =>
  root.getByRole("button", { name, exact: true });

suite.define(() => {
  it("keeps a Talk parent label after reloading without opening a transcript target", async () => {
    const messages = sequence([
      message("41", "user", "Should we use the blue cover?", self),
      message("42", "user", "Yes, use the blue one.", {
        ...peer,
        externalReply: { channelLabel: "Nextcloud", messageId: "41" },
      }),
    ]);
    await suite.withPage(
      { viewport: { width: 1000, height: 720 }, reducedMotion: "reduce" },
      async ({ page }) => {
        await preparePage(page, sessionKey, messages, "light", true);
        const reply = page.locator('.chat-bubble[data-entry-id="42"]');
        await reply.getByText("Yes, use the blue one.").waitFor();
        if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
          await page
            .locator(".chat-thread")
            .first()
            .screenshot({ path: path.join(suite.artifactDir, "talk-reply.png") });
        }
        const line = page
          .locator(".chat-group.user")
          .filter({ has: reply })
          .locator(".chat-reply-attribution");
        expect(await line.count()).toBe(1);
        expect(await line.textContent()).toContain("Reply to Nextcloud message #41");
        expect(await line.locator("a, button").count()).toBe(0);
        await page.reload();
        await line.getByText("Reply to Nextcloud message #41", { exact: true }).waitFor();
      },
    );
  });

  it("wraps a long external reply ID inside a narrow pane", async () => {
    const messageId = "W".repeat(256);
    const messages = sequence([
      message("42", "user", "A short response.", {
        ...peer,
        externalReply: { channelLabel: "Nextcloud", messageId },
      }),
    ]);
    await suite.withPage(
      { viewport: { width: 390, height: 900 }, hasTouch: true, reducedMotion: "reduce" },
      async ({ page }) => {
        await preparePage(page, sessionKey, messages, "light", true);
        const text = page.getByText(`Reply to Nextcloud message #${messageId}`, { exact: true });
        await text.waitFor();
        const line = page.locator(".chat-reply-attribution").filter({ has: text });
        if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
          await page.screenshot({ path: path.join(suite.artifactDir, "talk-narrow.png") });
        }
        const size = await line.evaluate((row) => ({
          overflow: row.scrollWidth - row.clientWidth,
          right: row.getBoundingClientRect().right,
          height: row.clientHeight,
          lineHeight: Number.parseFloat(getComputedStyle(row).lineHeight),
        }));
        expect(size.overflow, "external reply horizontal overflow").toBeLessThanOrEqual(1);
        expect(size.right).toBeLessThanOrEqual(390);
        expect(size.height).toBeGreaterThan(size.lineHeight);
        expect(await line.locator("a, button").count()).toBe(0);
      },
    );
  });

  it("reclaims avatar space only in the Home sidebar transcript", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" },
      async ({ page }) => {
        await installMockGateway(page, {
          sessionKey,
          sessions: [
            { key: sessionKey, label: "Release review", kind: "direct" },
            { key: "agent:main:main", label: "Home", kind: "direct" },
          ],
          historyMessages: sequence([
            ...history,
            message("quoted-answer", "assistant", "Thanks for checking.", {
              replyToId: "peer-first",
            }),
          ]),
          presenceUsers: [self, peer].map((person) => ({
            id: person.senderId,
            name: person.senderName,
            identity: person.senderIdentity,
            self: person === self,
          })),
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const avatars =
          ".chat-avatar:visible, .chat-avatar-slot:visible, .chat-author-avatar:visible";
        const thread = page.locator(".chat-thread").first();
        await thread.locator(".chat-group.user .chat-avatar:visible").first().waitFor();
        await thread.locator(".chat-group.assistant .chat-avatar:visible").first().waitFor();
        await page.locator(".sidebar-footer-bar__home").click();
        const panel = page.locator('openclaw-assistant-panel-content[destination="home"]');
        await panel.locator(".chat-group.assistant .chat-group-messages").first().waitFor();
        await replyButton(panel, "Replying to Jordan Lee").waitFor();
        if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
          await page
            .locator(".assistant-panel")
            .screenshot({ path: path.join(suite.artifactDir, "home-transcript.png") });
        }
        expect(await panel.locator(avatars).count()).toBe(0);
        for (const role of ["assistant", "user"]) {
          const group = panel.locator(`.chat-group.${role}`).first();
          const inset = await group.evaluate((row, side) => {
            const messages = row.querySelector(".chat-group-messages")!.getBoundingClientRect();
            const bounds = row.getBoundingClientRect();
            return side === "assistant"
              ? messages.left - bounds.left
              : bounds.right - messages.right;
          }, role);
          expect(inset).toBeLessThanOrEqual(4);
        }
        expect(await thread.locator(avatars).count()).toBeGreaterThan(0);
      },
    );
  });

  it.each(["reduce", "no-preference"] as const)(
    "returns to the latest message after revealing a reply target with %s motion",
    async (reducedMotion) => {
      const messages = sequence(
        Array.from({ length: 78 }, (_, index) =>
          message(
            `note-${index + 1}`,
            index % 2 === 0 ? "user" : "assistant",
            `Field note ${index + 1}`,
            index === 76 ? { replyToId: "note-10" } : {},
          ),
        ),
      );
      await suite.withPage(
        { viewport: { width: 1440, height: 900 }, reducedMotion },
        async ({ page }) => {
          await preparePage(page, `${sessionKey}-reveal`, messages, "dark");
          const thread = page.locator(".chat-thread");
          const latest = page.getByRole("button", { name: "Scroll to latest", exact: true });
          const reply = thread.locator('[data-entry-id="note-77"] .chat-reply-attribution__target');
          const returnToLatest = async () => {
            await latest.click();
            await expect.poll(() => chatThreadDistanceFromBottom(page)).toBeLessThanOrEqual(1);
            await waitForChatScrollIdle(page);
            expect(await chatThreadDistanceFromBottom(page)).toBeLessThanOrEqual(1);
          };
          await reply.waitFor();
          await thread.hover();
          await page.mouse.wheel(0, -1200);
          await returnToLatest();

          await reply.click();
          const original = thread.locator('[data-entry-id="note-10"].chat-bubble--reply-target');
          await original.waitFor();
          await original.waitFor({ state: "hidden" });
          expect((await visibleChatBubbleTexts(page)).join("\n")).toContain("Field note 10");
          expect(await chatThreadDistanceFromBottom(page)).toBeGreaterThan(900);
          await expect.poll(() => latest.count()).toBe(1);
          await returnToLatest();
          expect((await visibleChatBubbleTexts(page)).join("\n")).toContain("Field note 78");
          expect(await latest.count()).toBe(0);
        },
      );
    },
  );

  it.each(["explicit", "current", "automatic"])(
    "keeps the %s reply accessible when search hides the adjacent question",
    async (replyKind) => {
      const source = message("adjacent-prompt", "user", "Check the release checklist.", {
        ...peer,
        idempotencyKey: "adjacent-run:user",
      });
      const messages = sequence([
        message("thread-owner", "user", "Please review today's release.", self),
        source,
        message(
          "adjacent-answer",
          "assistant",
          "The checklist looks good.",
          {
            runId: "adjacent-run",
            ...(replyKind === "explicit" ? { replyToId: "adjacent-prompt" } : {}),
          },
          replyKind === "current" ? { openclawDelivery: { replyToCurrent: true } } : {},
        ),
        message("new-prompt", "user", "Now check the release notes.", peer),
        message("older-answer", "assistant", "One more detail about the checklist.", {
          replyToId: "adjacent-prompt",
          replyToMessage: { ok: true, message: source },
        }),
      ]);
      await suite.withPage(
        { viewport: { width: 1100, height: 1000 }, locale: "en-US" },
        async ({ page }) => {
          await preparePage(page, `${sessionKey}-adjacent`, messages, "dark", true);
          const adjacent = page.locator(
            '.chat-group.assistant:has([data-entry-id="adjacent-answer"])',
          );
          const older = page.locator('.chat-group.assistant:has([data-entry-id="older-answer"])');
          await page.locator('[data-entry-id="older-answer"]').waitFor();
          await adjacent.getByText("The checklist looks good.", { exact: true }).waitFor();
          if (replyKind === "automatic") {
            expect(await adjacent.locator(".chat-reply-attribution").count()).toBe(0);
          } else {
            await replyButton(adjacent, "Replying to Jordan Lee").waitFor();
          }
          await replyButton(older, "Replying to Jordan Lee").waitFor();
          expect(await adjacent.locator(".chat-reply-attribution__excerpt").count()).toBe(0);
          expect(await older.locator(".chat-reply-attribution__excerpt").textContent()).toBe(
            "Check the release checklist.",
          );
          await page.locator(".agent-chat__composer-combobox textarea").focus();
          await page.keyboard.press(
            (await page.evaluate(() => /Mac|iPhone|iPad|iPod/.test(navigator.platform)))
              ? "Meta+f"
              : "Control+f",
          );
          await page
            .getByRole("textbox", { name: "Search loaded messages", exact: true })
            .fill("looks good");
          expect(await page.locator('[data-entry-id="adjacent-prompt"]').count()).toBe(0);
          await expect
            .poll(() => adjacent.locator(".chat-reply-attribution__excerpt").allTextContents())
            .toEqual(["Check the release checklist."]);
        },
      );
    },
  );

  it("only attributes the answer when a subagent finishes between the prompt and reply", async () => {
    const messages = sequence([
      message("earlier-prompt", "user", "Check the release notes.", self),
      message("review-prompt", "user", "Can we share the release notes?", {
        ...peer,
        idempotencyKey: "reply-run:user",
      }),
      subagentCompletionMessage(
        message("review-finished", "assistant", "", { runId: "earlier-run" }),
        [{ runId: "review", sessionKey: "agent:main:subagent:review", label: "Release check" }],
      ),
      message(
        "review-answer",
        "assistant",
        "Yes. I checked the changes, and the notes are ready to share.",
        { runId: "reply-run" },
        { ...openAiAuthor, phase: "final_answer", stopReason: "stop" },
      ),
    ]);
    await suite.withPage(
      { viewport: { width: 1100, height: 750 }, colorScheme: "dark", locale: "en-US" },
      async ({ page }) => {
        await preparePage(page, `${sessionKey}-completion`, messages, "dark", true);
        const thread = page.locator(".chat-thread");
        const completion = thread.getByText("Release check", { exact: true });
        const answer = thread.locator('.chat-group.assistant:has([data-entry-id="review-answer"])');
        const line = replyButton(answer, "Replying to Jordan Lee");
        await completion.waitFor();
        await line.waitFor();
        const avatar = thread
          .locator(".chat-group.assistant")
          .filter({ hasText: "Release check" })
          .locator(":scope > .chat-avatar, :scope > .chat-avatar-slot");
        await expect
          .poll(async () => {
            const [label, face] = await Promise.all([
              completion.boundingBox(),
              avatar.boundingBox(),
            ]);
            return label && face
              ? Math.abs(label.y + label.height / 2 - face.y - face.height / 2)
              : Infinity;
          })
          .toBeLessThanOrEqual(1);
        if (process.env.OPENCLAW_CONTROL_UI_E2E_ARTIFACT_DIR) {
          await thread.screenshot({ path: path.join(suite.artifactDir, "completion-reply.png") });
        }
        expect(await replyButton(thread, "Replying to Jordan Lee").count()).toBe(1);
        expect((await completion.boundingBox())!.y).toBeLessThan((await line.boundingBox())!.y);
      },
    );
  });

  it("keeps the reply line above completed work across an automatic resumption", async () => {
    const resumedSession = "agent:main:dashboard:reply-strip-resumed-work";
    const messages = sequence([
      message("earlier-prompt", "user", "Review the checklist.", self),
      message("review-prompt", "user", "Check notes and tests.", {
        idempotencyKey: "review-run:user",
        ...peer,
      }),
      message(
        "first-run-work",
        "toolResult",
        "Updated controls.",
        { runId: "review-run" },
        { toolName: "read", toolCallId: "read-release-notes" },
      ),
      message(
        "resumed-work",
        "toolResult",
        "The focused tests passed.",
        { runId: "announce:review-complete" },
        { toolName: "exec", toolCallId: "check-test-results" },
      ),
      message(
        "resumed-answer",
        "assistant",
        "The checklist is ready to share.",
        { runId: "announce:review-complete" },
        { ...openAiAuthor, phase: "final_answer", stopReason: "stop" },
      ),
    ]);
    await suite.withPage(
      { viewport: { width: 1440, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        await preparePage(page, resumedSession, messages, "dark", true);
        await page.locator('[data-entry-id="resumed-answer"]').waitFor();
        const answerGroup = page.locator(
          '.chat-group.assistant:has([data-entry-id="resumed-answer"])',
        );
        const line = replyButton(answerGroup, "Replying to Jordan Lee");
        const work = page.locator(".chat-work-group");
        await line.waitFor();
        await work.waitFor();
        await answerGroup.getByRole("img", { name: "OpenClaw", exact: true }).waitFor();
        await page
          .locator('.chat-group--peer:has([data-entry-id="review-prompt"]) .chat-avatar:visible')
          .waitFor();
        expect(await answerGroup.locator(".chat-work-group").count()).toBe(1);
        const lineBounds = await line.boundingBox();
        const workBounds = await work.boundingBox();
        expect(lineBounds).not.toBeNull();
        expect(workBounds).not.toBeNull();
        expect(lineBounds!.y + lineBounds!.height).toBeLessThanOrEqual(workBounds!.y);
        await work.getByRole("button").click();
        await answerGroup.locator(".chat-tool-msg-summary").filter({ hasText: "exec" }).click();
        await page.getByText("The focused tests passed.", { exact: true }).waitFor();
        expect(await answerGroup.locator(".chat-reply-attribution--reply").count()).toBe(1);
      },
    );
  });

  it.each([true, false])(
    "centers a single tool row on the avatar (reply line: %s)",
    async (shared) => {
      const key = `agent:main:dashboard:single-tool-row-${shared}`;
      const messages = sequence([
        ...(shared ? [message("earlier-prompt", "user", "Review the checklist.", peer)] : []),
        message("edit-prompt", "user", "Fix the rule.", {
          ...self,
          idempotencyKey: "edit-run:user",
        }),
        message(
          "edit-call",
          "assistant",
          "",
          { runId: "edit-run" },
          {
            content: [
              {
                type: "toolCall",
                id: "edit-rule",
                name: "edit",
                arguments: { path: "/repo/AGENTS.md", oldText: "old", newText: "new" },
              },
            ],
          },
        ),
        message(
          "edit-result",
          "toolResult",
          "Successfully replaced text.",
          { runId: "edit-run" },
          { toolName: "edit", toolCallId: "edit-rule" },
        ),
        message("edit-answer", "assistant", "The rule is fixed.", {
          runId: "edit-run",
          ...(shared ? { replyToId: "edit-prompt" } : {}),
        }),
      ]);
      await suite.withPage(
        { viewport: { width: 1200, height: 900 }, locale: "en-US" },
        async ({ page }) => {
          await preparePage(page, key, messages, "light", shared);
          const group = page.locator('.chat-group.assistant:has([data-entry-id="edit-answer"])');
          await group.locator(".chat-tool-row").waitFor();
          if (shared) {
            await replyButton(group, "Replying to Alice Chen").waitFor();
          }
          const [above, below, offset] = await group.evaluate((element) => {
            const text = (selector: string) => {
              const node = element.querySelector(selector);
              if (!node) {
                return undefined;
              }
              const range = document.createRange();
              range.selectNodeContents(node);
              return range.getClientRects()[0]!;
            };
            const center = (selector: string) => {
              const box = element.querySelector(selector)!.getBoundingClientRect();
              return box.top + box.height / 2;
            };
            const row = text(".chat-tool-row__verb")!;
            const reply = text(".chat-reply-attribution__label-text");
            return [
              reply ? row.top - reply.bottom : undefined,
              text('[data-entry-id="edit-answer"] .chat-text p')!.top - row.bottom,
              center(".chat-tool-row") - center(".chat-avatar-slot"),
            ];
          });
          expect(Math.abs(offset!)).toBeLessThanOrEqual(0.5);
          if (shared) {
            expect(Math.abs(below! - above!)).toBeLessThanOrEqual(1);
          } else {
            await page.setViewportSize({ width: 390, height: 844 });
            await page.reload();
            const toolRow = page.locator(
              ".chat-virtual-row:not([data-prepared-row]) .chat-tool-row",
            );
            await expect
              .poll(() =>
                toolRow.evaluateAll(([tool]) => {
                  if (!tool?.getClientRects().length) {
                    return -Infinity;
                  }
                  const row = tool.closest(".chat-virtual-row")!;
                  return tool.getBoundingClientRect().top - row.getBoundingClientRect().top;
                }),
              )
              .toBeGreaterThanOrEqual(0);
          }
        },
      );
    },
  );

  it.each(viewports)(
    "keeps participant actions owned by their message at $width px",
    async ({ width, height, touch, theme }) => {
      await suite.withPage(
        { viewport: { width, height }, locale: "en-US", hasTouch: touch },
        async ({ page }) => {
          await preparePage(page, sessionKey, history, theme);
          expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(touch);
          const own = page.locator('[data-entry-id="self-reply"]');
          const first = page.locator('[data-entry-id="peer-first"]');
          const reply = page.locator('[data-entry-id="peer-reply"]');
          const last = page.locator('[data-entry-id="peer-last"]');
          await reply.waitFor();
          expect({
            inline: await own.locator(":scope > .chat-reply-attribution--inline").count(),
            nested: await reply.locator(".chat-reply-attribution").count(),
            group: await replyButton(reply.locator(".."), "Replying to You").count(),
          }).toEqual({ inline: 1, nested: 0, group: 1 });
          const group = page.locator('.chat-group--peer:has([data-entry-id="peer-reply"])');
          const actionFor = async (bubble: Locator) => {
            const key = await bubble.getAttribute("data-message-id");
            const owner = group.locator('[data-message-actions-for="' + key + '"]');
            expect(await owner.count()).toBe(1);
            return replyButton(owner, "Reply to message");
          };
          const geometry = () =>
            group.evaluate((element) => {
              const thread = element.closest(".chat-thread")!;
              return [...element.querySelectorAll(".chat-bubble")].map((bubble) => {
                const bounds = bubble.getBoundingClientRect();
                return [bounds.top + thread.scrollTop, bounds.height, bounds.width];
              });
            });
          const interactiveOwners = () =>
            group
              .locator("[data-message-actions-for]")
              .evaluateAll((owners) =>
                owners
                  .filter((owner) =>
                    [...owner.querySelectorAll("button")].some(
                      (button) => getComputedStyle(button).pointerEvents !== "none",
                    ),
                  )
                  .map((owner) => owner.getAttribute("data-message-actions-for")),
              );
          await first.scrollIntoViewIfNeeded();
          const resting = await geometry();
          const expectRevealed = async (action: Locator, key: string | null) => {
            await expect
              .poll(() => action.evaluate((element) => Number(getComputedStyle(element).opacity)))
              .toBeGreaterThan(0.5);
            await expect.poll(interactiveOwners).toEqual([key]);
            expect(await geometry()).toEqual(resting);
          };
          const messages = [
            ["peer-first", first, "The desktop controls work."],
            ["peer-reply", reply, "The checklist is ready."],
            ["peer-last", last, "I checked the mobile controls too."],
          ] as const;
          for (const [id, bubble, content] of messages) {
            const action = await actionFor(bubble);
            const key = await bubble.getAttribute("data-message-id");
            await action.focus();
            await expectRevealed(action, key);
            if (!touch && id !== "peer-last") {
              const actionBounds = await action.boundingBox();
              const bubbleBounds = await bubble.boundingBox();
              expect(actionBounds).not.toBeNull();
              expect(bubbleBounds).not.toBeNull();
              expect(Math.abs(actionBounds!.x - bubbleBounds!.x)).toBeLessThanOrEqual(1);
            }
            if (touch) {
              expect(
                await action.evaluate((button) => {
                  const bounds = button.getBoundingClientRect();
                  return [1, 43].map((offset) =>
                    button.contains(
                      document.elementFromPoint(
                        bounds.left + bounds.width / 2,
                        bounds.bottom - offset,
                      ),
                    ),
                  );
                }),
              ).toEqual([true, true]);
            }
            await action.press("Enter");
            const preview = page.locator(".chat-reply-preview:has(.chat-reply-preview__dismiss)");
            const strip = preview.locator(
              ".chat-reply-attribution__name, .chat-reply-preview__text",
            );
            await expect.poll(() => strip.allTextContents()).toEqual(["Jordan Lee", content]);
            await preview.getByRole("button", { name: "Cancel reply" }).click();
            await action.evaluate((button) => button.blur());
            await page.mouse.move(0, 0);
          }
          await expect.poll(interactiveOwners).toEqual([]);
          for (const [, bubble] of messages) {
            const action = await actionFor(bubble);
            const key = await bubble.getAttribute("data-message-id");
            if (touch) {
              await bubble.locator(".chat-text").tap();
            } else {
              await bubble.hover();
            }
            await expectRevealed(action, key);
          }
          if (touch) {
            await last.locator(".chat-text").tap();
          } else {
            await page.mouse.move(0, 0);
          }
          await expect.poll(interactiveOwners).toEqual([]);
        },
      );
    },
  );
});
