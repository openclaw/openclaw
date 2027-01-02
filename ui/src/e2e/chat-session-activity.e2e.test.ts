import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  createChatFlowE2eSuite,
  installMockGateway,
} from "./chat-flow.test-support.ts";
import { twoFrames } from "./chat-presentation.test-support.ts";

const suite = createChatFlowE2eSuite();
const messageBody = ".chat-session-activity__message";
const runSelector = "a[data-cron-run-link]";
const disclosure = ".chat-message-disclosure__toggle";
const turn = (role: string, content: string, timestamp: number) => ({ role, content, timestamp });
function delivery(
  sessionKey: string,
  content: string,
  seq: number,
  provenance: {
    kind: string;
    sourceTool: string;
    sourceSummary?: string;
    jobId?: string;
    runId?: string;
  },
  label?: string,
) {
  return {
    ...turn("assistant", content, 1000 + seq),
    provenance: { ...provenance, sourceSessionKey: sessionKey },
    senderSession: { sessionKey, agentId: "main", ...(label ? { label } : {}) },
    __openclaw: {
      id: "delivery-" + seq,
      seq,
      ...(provenance.kind === "inter_session" ? { runId: "run-" + seq } : {}),
      turnBoundary: true,
    },
  };
}
const cron = (jobId: string, runId: string) => ({
  kind: "internal_system",
  sourceTool: "cron",
  jobId,
  runId,
});
const row = (key: string, displayName: string) => ({
  key,
  displayName,
  kind: "direct",
  updatedAt: 1,
});
async function openActivity(
  page: Page,
  sessionKey: string,
  sessions: ReturnType<typeof row>[],
  historyMessages: unknown[],
) {
  await installMockGateway(page, { sessionKey, sessions, historyMessages });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  const activity = page.locator(".chat-session-activity");
  return { activity, summary: activity.locator("summary"), thread: page.locator(".chat-thread") };
}
async function openRun(page: Page, job: string, run: string) {
  await page.waitForURL(
    (url) =>
      url.pathname.endsWith("/automations") &&
      url.searchParams.get("job") === job &&
      url.searchParams.get("run") === run,
  );
}

suite.define(() => {
  it("shows a sent message as queued until the receiving chat has it", async () => {
    const key = "agent:main:dashboard:sender";
    const artifacts = createControlUiE2eArtifactDir("sent-message-states");
    const sends = [
      ["release", "Release notes", "The release notes are ready.", {}],
      ["review", "Code review", "Please also check the login page.", { unread: true }],
      ["deploy", "Deploy watch", "The deploy finished at noon.", { failed: true }],
      ["docs", "Docs update", "Please add the new setting.", { unread: true }],
      ["billing", "Billing", "Please check the invoice.", { notSent: true }],
    ] as const;
    const target = (id: string) => "agent:main:dashboard:" + id;
    const receipts = (id: string, receipt: { state: string; cancelled?: true }) => ({
      messages: [],
      inputReceipts: [{ runId: "send-" + id, ...receipt }],
      sessionId: id + "-id",
    });
    await suite.withPage(
      { viewport: { width: 1000, height: 900 }, locale: "en-US", serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessionKey: key,
          sessions: [
            { ...row(key, "Coordinator"), hasActiveRun: true, activeRunIds: ["sender-run"] },
            ...sends.map(([id, name]) => row(target(id), name)),
            row(target("wiki"), "Wiki"),
          ],
          methodResponses: {
            "sessions.get": {
              cases: sends.map(([id]) => ({
                match: { key: target(id) },
                response:
                  id === "billing"
                    ? { messages: [], inputReceipts: [] }
                    : receipts(id, {
                        state: id === "deploy" || id === "release" ? "consumed" : "pending",
                        ...(id === "docs" ? { cancelled: true as const } : {}),
                      }),
              })),
            },
          },
          historyMessages: [
            turn("user", "Tell the other chats what they need to know.", 1000),
            ...sends.flatMap(([id, , message, kind], index) => [
              {
                ...turn("assistant", "", 2000 + index * 2),
                content: [
                  ...(index ? [] : [{ type: "text", text: "I will tell them now." }]),
                  {
                    type: "toolCall",
                    id: "call-" + id,
                    name: "sessions_send",
                    arguments: { sessionKey: target(id), message },
                  },
                ],
                __openclaw: { id: "call-" + id, seq: 2 + index * 2, runId: "sender-run" },
              },
              {
                role: "toolResult",
                toolCallId: "call-" + id,
                toolName: "sessions_send",
                timestamp: 2001 + index * 2,
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      runId: "send-" + id,
                      sessionKey: target(id),
                      ...("failed" in kind
                        ? { status: "error", error: "The run failed.", sentBeforeError: true }
                        : "notSent" in kind
                          ? { status: "error", error: "It was not sent.", notSent: true }
                          : {
                              status: "accepted",
                              targetDisposition: "unread" in kind ? "steered" : "queued",
                            }),
                    }),
                  },
                ],
                __openclaw: { id: "result-" + id, seq: 3 + index * 2, runId: "sender-run" },
              },
            ]),
            {
              ...turn("assistant", "", 3000),
              content: [
                {
                  type: "toolCall",
                  id: "call-wiki",
                  name: "sessions_send",
                  arguments: { sessionKey: target("wiki"), message: "Please update the page." },
                },
              ],
              __openclaw: { id: "call-wiki", seq: 20, runId: "sender-run" },
            },
          ],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        const cards = page.locator(".chat-group--sent-message");
        await cards.nth(4).waitFor();
        const labels = () => cards.locator(".chat-reply-attribution").allInnerTexts();
        const picture = async (name: string) => {
          await twoFrames(page);
          await page
            .locator(".chat-thread")
            .screenshot({ path: path.join(artifacts, name + ".png"), animations: "disabled" });
        };
        await page.waitForTimeout(1_000);
        await picture("states");
        const gaps = await page.locator(".chat-thread").evaluate((thread) => {
          const text = [...thread.querySelectorAll(".chat-text")].find(
            (element) => element.textContent?.trim() === "I will tell them now.",
          );
          const sent = [...thread.querySelectorAll(".chat-group--sent-message")];
          const top = (card?: Element) =>
            card?.querySelector(".chat-reply-attribution")?.getBoundingClientRect().top ??
            Number.NaN;
          const end = sent[0]?.querySelector(".chat-session-activity__meta");
          return [
            top(sent[0]) - (text?.getBoundingClientRect().bottom ?? Number.NaN),
            top(sent[1]) - (end?.getBoundingClientRect().bottom ?? Number.NaN),
          ];
        });
        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(0);
        expect(Math.max(...gaps)).toBeLessThanOrEqual(20);
        await expect
          .poll(labels)
          .toEqual([
            expect.stringMatching(/^Sent message/u),
            expect.stringMatching(/^Queued message/u),
            expect.stringMatching(/^Sent message/u),
            expect.stringMatching(/^Message not sent/u),
            expect.stringMatching(/^Message not sent/u),
          ]);
        await gateway.setMethodResponse("sessions.get", receipts("review", { state: "consumed" }));
        await gateway.emitGatewayEvent("sessions.changed", {
          sessionKey: target("review"),
          reason: "turn",
        });
        await expect.poll(async () => (await labels())[1]).toMatch(/^Sent message/u);
        await picture("arrived");
        const buttons = page.getByRole("button", { name: "Send again" });
        const again = cards.nth(3).getByRole("button", { name: "Send again" });
        expect(await again.count()).toBe(1);
        expect(await buttons.count()).toBe(1);
        const receipt = (runId: string, state: string, cancelled?: true) => ({
          runId,
          state,
          ...(cancelled ? { cancelled } : {}),
        });
        const first = receipt("send-docs", "pending", true);
        const second = (state: string) => ({
          messages: [],
          inputReceipts: [first, receipt("send-docs:resend", state)],
          sessionId: "docs-id",
        });
        await gateway.setMethodResponse("sessions.get", {
          messages: [],
          inputReceipts: [first],
          sessionId: "docs-id",
        });
        await gateway.deferNext("chat.send");
        await again.click();
        const sent = await gateway.waitForRequest("chat.send");
        expect(sent.params).toMatchObject({
          sessionKey: target("docs"),
          message: "Please add the new setting.",
          expectedSessionId: "docs-id",
          idempotencyKey: "send-docs:resend",
        });
        expect(await again.count()).toBe(0);
        await gateway.setMethodResponse("sessions.get", second("pending"));
        await gateway.resolveDeferred("chat.send", {
          runId: "send-docs:resend",
          status: "started",
        });
        await expect.poll(async () => (await labels())[3]).toMatch(/^Queued message/u);
        await picture("sent-again");
        await gateway.setMethodResponse("sessions.get", second("consumed"));
        await page.reload();
        await cards.nth(3).waitFor();
        await expect.poll(async () => (await labels())[3]).toMatch(/^Sent message/u);
        expect(await again.count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        for (const sessionCreatedAt of [null, 5_000]) {
          await gateway.setMethodResponse("sessions.get", {
            messages: [],
            inputReceipts: [],
            sessionCreatedAt,
            ...(sessionCreatedAt ? { sessionId: "new-id" } : {}),
          });
          await page.reload();
          await cards.nth(4).waitFor();
          await expect
            .poll(labels)
            .toEqual(sends.map(() => expect.stringMatching(/^Chat deleted/u)));
          expect(await buttons.count()).toBe(0);
        }
        await picture("deleted");
        await gateway.setMethodResponse("sessions.get", {
          ...second("consumed"),
          sessionCreatedAt: 5_000,
        });
        await page.reload();
        await cards.nth(3).waitFor();
        await expect.poll(async () => (await labels())[3]).toMatch(/^Sent message/u);
        await picture("sent-to-new-chat");
      },
    );
  });
  it.each([true, false])(
    "keeps automation disclosure and run navigation stable (labeled=%s)",
    async (labeled) => {
      const key = "agent:main:dashboard:automation";
      const artifacts = createControlUiE2eArtifactDir(
        labeled ? "automation-activity" : "automation-activity-summary",
      );
      const answerText = "The checks are passing. The pull request is ready to merge.";
      const [job, run] = labeled ? ["job-0", "run-0"] : ["morning-briefing", "run-7"];
      const labels = labeled
        ? ["Auto-fix CI and address comments", "Auto-merge when ready"]
        : [undefined];
      await suite.withPage(
        {
          viewport: labeled ? { width: 1440, height: 1000 } : { width: 1280, height: 800 },
          ...(labeled ? {} : { colorScheme: "dark" as const }),
          locale: "en-US",
          serviceWorkers: "block",
        },
        async ({ page }) => {
          const { activity, thread } = await openActivity(
            page,
            key,
            [row(key, "Review pull request")],
            [
              turn("user", "Check this pull request and land it when it is ready.", 1000),
              ...labels.map((label, i) =>
                delivery(
                  key,
                  labeled
                    ? "Verify the current pull request and preserve review gates. ".repeat(30) +
                        "End of automation prompt."
                    : "Summarize overnight pull request activity and failing checks in three bullets.",
                  i + 2,
                  cron(labeled ? "job-" + i : job, labeled ? "run-" + i : run),
                  label,
                ),
              ),
              {
                ...turn("assistant", answerText, labeled ? 4000 : 3000),
                phase: "final_answer",
                __openclaw: { id: "answer", seq: labels.length + 2, runId: "answer-run" },
              },
            ],
          );
          const answer = page.getByText(answerText, { exact: true });
          await answer.waitFor();
          const first = activity.first();
          const summary = first.locator("summary");
          const link = summary.locator(runSelector);
          const body = first.locator(messageBody);
          const capture = async (state: "collapsed" | "expanded") => {
            const frame = await takeControlUiScreenshotFrame(
              page,
              thread,
              labeled ? [answer] : [summary, answer],
              { animations: "disabled", elements: labeled ? [thread] : [thread, summary] },
            );
            const names = labeled ? ["desktop"] : [state, state + "-summary"];
            for (const [index, name] of names.entries()) {
              await writeFile(path.join(artifacts, name + ".png"), frame.elements[index]!.png);
            }
            return summary.evaluate((element) => {
              const source = element.querySelector("a[data-cron-run-link]");
              return {
                markup: element.innerHTML.replace(/<!--[^]*?-->/gu, ""),
                text: element.textContent?.replace(/\s+/gu, " ").trim(),
                width: element.querySelector(".chat-reply-attribution")?.getBoundingClientRect()
                  .width,
                sourceColor: source ? getComputedStyle(source).color : null,
              };
            });
          };
          expect([
            await activity.count(),
            await page.locator(".chat-group--forwarded").count(),
            await body.count(),
          ]).toEqual([labels.length, 0, 0]);
          expect(await link.getAttribute("href")).toBe(`/automations?job=${job}&run=${run}`);
          const collapsed = await capture("collapsed");
          if (labeled) {
            expect(await summary.textContent()).toContain(labels[0]);
            await summary.focus();
            await summary.press("Enter");
          } else {
            await summary.getByText("1 update from", { exact: true }).click();
          }
          await first
            .getByText(labeled ? /End of automation prompt.$/ : /in three bullets\.$/u)
            .waitFor();
          if (labeled) {
            expect(await first.locator(runSelector).getAttribute("href")).toBe(
              `/automations?job=${job}&run=${run}`,
            );
            expect(await first.locator(disclosure).count()).toBe(0);
          } else {
            expect(await capture("expanded")).toEqual(collapsed);
            expect(collapsed.text).toBe("1 update from Automation");
            expect(await link.locator(".session-link-icon svg").count()).toBe(1);
          }
          await summary.focus();
          await summary.press(labeled ? "Space" : "Enter");
          await body.waitFor({ state: "detached" });
          if (labeled) {
            const mobile = await takeControlUiScreenshotFrame(page, thread, [summary, answer], {
              animations: "disabled",
              viewport: { width: 390, height: 844 },
            });
            await writeFile(path.join(artifacts, "mobile.png"), mobile.png);
          }
          const toggles = await first.evaluateHandle((details) => {
            const observed = { count: 0 };
            new MutationObserver((records) => {
              observed.count += records.length;
            }).observe(details, { attributeFilter: ["open"] });
            return observed;
          });
          await link.click();
          await openRun(page, job, run);
          expect(await toggles.evaluate((observed) => observed.count)).toBe(0);
        },
      );
    },
  );

  it.each([1440, 390])(
    "collapses incoming messages like the user's own long message at %ipx",
    async (width) => {
      const key = "agent:main:reader";
      const source = "agent:main:review";
      const provenance = { kind: "inter_session", sourceTool: "sessions_send" };
      const long = [
        "Review the update.",
        "Check the desktop layout.",
        "Check the mobile layout.",
        "Verify keyboard access.",
        "Record the outcome.",
        "Share the results.",
      ].join("\n");
      await suite.withPage(
        {
          viewport: { width, height: 844 },
          hasTouch: width === 390,
          locale: "en-US",
          colorScheme: "light",
          serviceWorkers: "block",
        },
        async ({ page }) => {
          const { thread } = await openActivity(
            page,
            key,
            [row(key, "Reader"), row(source, "Review session")],
            [
              delivery(source, long, 1, provenance),
              delivery(source, "All checks passed.\nReady for review.", 2, provenance),
              turn("assistant", "I will review the results.", 2000),
            ],
          );
          const group = thread.locator(".chat-group--inter-session");
          const bubbles = group.locator(".chat-bubble");
          const first = bubbles.first();
          await first.getByText("Review the update.", { exact: false }).first().waitFor();
          await page.evaluate(() => document.fonts.ready);
          if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
            await group.screenshot({
              path: path.join(
                createControlUiE2eArtifactDir("inter-session-preview"),
                width + "-preview.png",
              ),
            });
          }
          const more = first.getByRole("button", { name: "Show more" });
          expect(await more.isVisible()).toBe(true);
          const content = first.locator(".chat-message-disclosure__content");
          const heightInLines = () =>
            content.evaluate(
              (node) =>
                node.getBoundingClientRect().height /
                Number.parseFloat(getComputedStyle(node.querySelector(".chat-text")!).lineHeight),
            );
          expect(await heightInLines()).toBeGreaterThan(4.6);
          expect(await heightInLines()).toBeLessThan(5);
          expect(await content.evaluate((node) => getComputedStyle(node).maskImage)).toContain(
            "linear-gradient",
          );
          expect(await bubbles.nth(1).getByRole("button", { name: "Show more" }).count()).toBe(0);
          if (width === 390) {
            await more.tap();
            await expect
              .poll(() => first.locator(disclosure).evaluate((button) => button.matches(":active")))
              .toBe(false);
          } else {
            await more.press("Enter");
          }
          expect(await heightInLines()).toBeGreaterThanOrEqual(5.9);
          await first.getByRole("button", { name: "Show less" }).press("Space");
          await expect.poll(heightInLines).toBeLessThan(5);
        },
      );
    },
  );

  it.each([1440, 390])(
    "keeps incoming source messages left-aligned and navigable at %ipx",
    async (width) => {
      const key = "agent:main:activity-reader";
      const sourceKey = "agent:main:activity-source";
      const label = "Verification session";
      await suite.withPage(
        {
          viewport: { width, height: 844 },
          hasTouch: width === 390,
          colorScheme: "light",
          locale: "en-US",
          serviceWorkers: "block",
        },
        async ({ page }) => {
          const { thread } = await openActivity(
            page,
            key,
            [row(key, "Reader"), row(sourceKey, label)],
            [
              turn("user", "Verify the migration receipts.", 500),
              ...[
                "The verification receipt covers the original install and the saved-session replay. " +
                  "The team confirmed that all three migration checks completed without retrying any step. " +
                  "The original receipt contains the notes and final outcome.",
                "Receipt 2.\nSee notes.",
                Array.from({ length: 5 }, (_, index) => `Line ${index + 1}`).join(
                  "\r\n\u2028\u2029" + "\n".repeat(56),
                ),
              ].map((sourceSummary, index) => {
                const seq = index + 1;
                return delivery(
                  sourceKey,
                  seq === 1
                    ? "A longer original was sent. [Open verification notes](https://example.test/migration-notes)\n\n" +
                        Array.from(
                          { length: 32 },
                          (_, line) => `Verification detail ${line + 1}.`,
                        ).join("\n\n") +
                        "\n\nEnd of receipt 1"
                    : seq === 2
                      ? "Original receipt two.\n\n[Read the short receipt](https://example.test/short-receipt)"
                      : "End of receipt 3",
                  seq,
                  {
                    kind: "inter_session",
                    sourceTool: "sessions_send",
                    sourceSummary,
                  },
                  label,
                );
              }),
              turn(
                "assistant",
                Array.from(
                  { length: 36 },
                  (_, line) => `Later transcript paragraph ${line + 1}.`,
                ).join("\n\n"),
                2000,
              ),
            ],
          );
          await thread.getByText("Later transcript paragraph 36.", { exact: true }).waitFor();
          await thread.evaluate((element) => {
            element.scrollTop = 0;
          });
          const group = page.locator(".chat-group--inter-session");
          const user = thread.locator(".chat-group.user:not(.chat-group--inter-session)");
          await user.waitFor();
          const source = group.locator(".chat-group-messages > .chat-reply-attribution");
          const link = source.locator("a[data-session-key]");
          await link.getByText(label, { exact: true }).waitFor();
          const activity = group.locator(".chat-message-disclosure--description");
          expect(await group.count()).toBe(1);
          expect(await activity.count()).toBe(3);
          expect(await activity.locator("a[data-session-key]").count()).toBe(0);
          const geometry = () =>
            group.evaluate((element) => {
              const avatar = element
                .querySelector(".chat-avatar, .chat-avatar-slot")!
                .getBoundingClientRect();
              const bubble = element.querySelector(".chat-bubble")!.getBoundingClientRect();
              const from = element
                .querySelector(".chat-reply-attribution")!
                .getBoundingClientRect();
              return {
                avatarWidth: avatar.width,
                avatarRight: avatar.right,
                bubbleLeft: bubble.left,
                sourceLeft: from.left,
                sourceBottom: from.bottom,
                bubbleTop: bubble.top,
              };
            });
          const collapsed = await geometry();
          if (width === 390) {
            expect(collapsed.avatarWidth).toBe(0);
          } else {
            expect(collapsed.avatarWidth).toBeGreaterThan(0);
          }
          expect(collapsed.avatarRight).toBeLessThan(collapsed.bubbleLeft);
          const columns = await Promise.all(
            [group, user].map((locator) =>
              locator.evaluate((element) =>
                getComputedStyle(element).getPropertyValue("--chat-message-column-max"),
              ),
            ),
          );
          expect(columns[0]).toBe(columns[1]);
          expect(Math.abs(collapsed.sourceLeft - collapsed.bubbleLeft)).toBeLessThan(1);
          expect(collapsed.sourceBottom).toBeLessThanOrEqual(collapsed.bubbleTop);
          const first = activity.first();
          const preview = first.locator(".chat-message-disclosure__content");
          const shortPreview = activity.nth(1).locator(".chat-message-disclosure__content");
          const toggle = first.locator(".chat-message-disclosure__toggle");
          const firstEntry = group.locator(".chat-inter-session-message").first();
          if (width === 390) {
            await first.locator(".chat-message-disclosure__description").tap();
          } else {
            await first.hover();
          }
          for (const action of [".chat-copy-btn", ".chat-reply-btn"]) {
            const button = firstEntry.locator(action);
            expect(await button.evaluate((node) => getComputedStyle(node).pointerEvents)).toBe(
              "auto",
            );
            expect(
              await group
                .locator(".chat-inter-session-message")
                .nth(1)
                .locator(action)
                .evaluate((node) => getComputedStyle(node).pointerEvents),
            ).toBe("none");
          }
          const timeOpacity = (index: number) =>
            group
              .locator(".chat-inter-session-message")
              .nth(index)
              .locator(".chat-group-timestamp")
              .evaluate((node) => getComputedStyle(node).opacity);
          await expect.poll(() => timeOpacity(0)).toBe("1");
          expect(await timeOpacity(1)).toBe("0");
          if (width === 390) {
            await preview.and(first.locator("[data-preview-overflow]")).waitFor();
            expect(await preview.evaluate((node) => getComputedStyle(node).maskImage)).toContain(
              "linear-gradient",
            );
          } else {
            expect(await preview.evaluate((node) => getComputedStyle(node).maskImage)).toBe("none");
          }
          expect(await shortPreview.evaluate((node) => getComputedStyle(node).maskImage)).toBe(
            "none",
          );
          expect(await activity.nth(1).getByRole("button", { name: "Show more" }).isVisible()).toBe(
            true,
          );
          expect(await first.locator("summary, .chat-session-activity__chevron").count()).toBe(0);
          const sparse = activity.nth(2).locator(".chat-message-disclosure__content");
          expect(await sparse.evaluate((node) => getComputedStyle(node).maskImage)).toBe("none");
          const legacyLines = await sparse
            .locator(".chat-message-disclosure__description")
            .evaluate((node) => {
              const text = document.createRange();
              text.selectNodeContents(node);
              return new Set(
                [...text.getClientRects()].filter((rect) => rect.width > 0).map((rect) => rect.top),
              ).size;
            });
          expect(legacyLines).toBeLessThan(3);
          expect(await toggle.textContent()).toBe("Show more");
          expect(await toggle.getAttribute("aria-expanded")).toBe("false");
          expect(await first.locator(".chat-message-disclosure__original").count()).toBe(0);
          const placement = await first.evaluate((node) => {
            const button = node.querySelector("button")!.getBoundingClientRect();
            const content = node
              .querySelector(".chat-message-disclosure__content")!
              .getBoundingClientRect();
            return {
              underneath: button.top >= content.bottom,
              alignedLeft: Math.abs(button.left - content.left) < 1,
            };
          });
          expect(placement).toEqual({ underneath: true, alignedLeft: true });
          const toggleElement = await toggle.elementHandle();
          await toggle.focus();
          await toggle.press("Enter");
          await first.getByText(/End of receipt 1$/).waitFor();
          expect(await toggle.textContent()).toBe("Show less");
          expect(await toggle.getAttribute("aria-expanded")).toBe("true");
          expect(
            await toggle.evaluate((button) => {
              const original = document.getElementById(button.getAttribute("aria-controls")!);
              return (
                original?.nextElementSibling === button &&
                original.getBoundingClientRect().bottom <= button.getBoundingClientRect().top &&
                original.querySelectorAll("p").length > 1
              );
            }),
          ).toBe(true);
          expect(
            await toggle.evaluate((button, original) => button === original, toggleElement),
          ).toBe(true);
          await expect
            .poll(
              () =>
                toggle.evaluate(
                  (button) => document.activeElement?.id === button.getAttribute("aria-controls"),
                ),
              { message: "keyboard expansion focuses the original before its first link" },
            )
            .toBe(true);
          await page.keyboard.press("Tab");
          expect(
            await first
              .getByRole("link", { name: "Open verification notes" })
              .evaluate((originalLink) => document.activeElement === originalLink),
          ).toBe(true);
          expect(await activity.nth(1).locator("button").getAttribute("aria-expanded")).toBe(
            "false",
          );
          expect(
            await preview.evaluate((node) => ({
              mask: getComputedStyle(node).maskImage,
              clipped: node.scrollHeight > node.clientHeight + 1,
            })),
          ).toEqual({ mask: "none", clipped: false });
          expect((await geometry()).bubbleLeft).toBeCloseTo(collapsed.bubbleLeft, 0);
          expect(
            await first.locator(".chat-message-disclosure__original").evaluate((body) => {
              const style = getComputedStyle(body);
              const previewBounds = body
                .closest(".chat-message-disclosure")!
                .querySelector(".chat-message-disclosure__description")!
                .getBoundingClientRect();
              const original = body.getBoundingClientRect();
              return {
                rule: style.borderBlockStartWidth,
                sideBorder: style.borderInlineStartWidth,
                gap: body.querySelector("p")!.getBoundingClientRect().top - previewBounds.bottom,
                inset:
                  Math.abs(original.left - previewBounds.left) < 1 &&
                  Math.abs(original.right - previewBounds.right) < 1,
              };
            }),
          ).toEqual({
            rule: "0px",
            sideBorder: "0px",
            gap: await thread
              .getByText("Later transcript paragraph 1.", { exact: true })
              .evaluate((p) => {
                return (
                  p.nextElementSibling!.getBoundingClientRect().top -
                  p.getBoundingClientRect().bottom
                );
              }),
            inset: true,
          });
          expect(await first.locator(".chat-reply-attribution, .chat-bubble").count()).toBe(0);
          await toggle.scrollIntoViewIfNeeded();
          await twoFrames(page);
          await toggle.press("Space");
          await first.getByText(/End of receipt 1$/).waitFor({ state: "detached" });
          expect(await first.locator(".chat-message-disclosure__original").count()).toBe(0);
          expect(await toggle.textContent()).toBe("Show more");
          await expect
            .poll(() =>
              toggle.evaluate((button) => {
                const box = button.getBoundingClientRect();
                const threadBounds = button.closest(".chat-thread")!.getBoundingClientRect();
                return {
                  focused: document.activeElement === button,
                  visible: box.top >= threadBounds.top && box.bottom <= threadBounds.bottom,
                };
              }),
            )
            .toEqual({ focused: true, visible: true });
          const compact = activity.nth(1);
          const compactToggle = compact.getByRole("button", { name: "Show more" });
          const widthGeometry = () =>
            compact.evaluate((element) => {
              const bubble = element.closest(".chat-bubble")!.getBoundingClientRect();
              const column = element.closest(".chat-group-messages")!.getBoundingClientRect();
              const description = element
                .querySelector(".chat-message-disclosure__description")!
                .getBoundingClientRect();
              const original = element
                .querySelector(".chat-message-disclosure__original")
                ?.getBoundingClientRect();
              return {
                bubbleWidth: bubble.width,
                bubbleLeft: bubble.left,
                bubbleRight: bubble.right,
                columnWidth: column.width,
                columnRight: column.right,
                descriptionWidth: description.width,
                descriptionLeft: description.left,
                originalWidth: original?.width,
                originalLeft: original?.left,
                pageOverflow: document.documentElement.scrollWidth > innerWidth,
              };
            });
          const narrow = await widthGeometry();
          const closedSiblingWidth = await sparse.evaluate((element) => element.clientWidth);
          expect(narrow.bubbleWidth).toBeLessThan(narrow.columnWidth - 24);
          await compactToggle.click();
          await compact.getByText("Original receipt two.", { exact: true }).waitFor();
          await expect
            .poll(() =>
              compact.evaluate(
                (entry) =>
                  entry.contains(document.activeElement) &&
                  document.activeElement?.id ===
                    entry.querySelector("button")?.getAttribute("aria-controls"),
              ),
            )
            .toBe(true);
          await page.keyboard.press("Tab");
          expect(
            await compact
              .getByRole("link", { name: "Read the short receipt" })
              .evaluate((originalLink) => document.activeElement === originalLink),
          ).toBe(true);
          const wide = await widthGeometry();
          expect(wide.bubbleRight).toBeLessThanOrEqual(wide.columnRight + 1);
          expect(wide.bubbleLeft).toBeCloseTo(narrow.bubbleLeft, 0);
          expect(wide.descriptionWidth).toBeCloseTo(wide.originalWidth!, 0);
          expect(wide.descriptionLeft).toBeCloseTo(wide.originalLeft!, 0);
          expect(wide.pageOverflow).toBe(false);
          expect(await sparse.evaluate((element) => element.clientWidth)).toBe(closedSiblingWidth);
          await compact.getByRole("button", { name: "Show less" }).press("Space");
          await compact
            .getByText("Original receipt two.", { exact: true })
            .waitFor({ state: "detached" });
          expect((await widthGeometry()).bubbleWidth).toBeCloseTo(narrow.bubbleWidth, 0);

          const pane = page.locator(".chat-pane-cache__pane--active");
          await pane.locator(".agent-chat__composer-combobox textarea").focus();
          const findShortcut = await page.evaluate(() =>
            /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "Meta+f" : "Control+f",
          );
          await page.keyboard.press(findShortcut);
          await pane
            .getByRole("textbox", { name: "Search loaded messages" })
            .fill("Original receipt two.");
          const searchEntry = activity.first();
          await expect.poll(() => activity.count()).toBe(1);
          await searchEntry.getByText("Original receipt two.", { exact: true }).waitFor();
          expect(await searchEntry.locator(disclosure).count()).toBe(0);
          const searchGap = await searchEntry.evaluate(
            (entry) =>
              entry.closest(".chat-group-messages")!.getBoundingClientRect().right -
              entry.closest(".chat-bubble")!.getBoundingClientRect().right,
          );
          expect(searchGap).toBeGreaterThanOrEqual(-1);
          await pane.getByRole("button", { name: "Close search", exact: true }).click();
          await link.scrollIntoViewIfNeeded();
          await twoFrames(page);
          await link.click();
          await page.waitForURL((url) => url.pathname.includes("activity-source"));
        },
      );
    },
  );
});
