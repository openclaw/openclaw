import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  createChatFlowE2eSuite,
  installMockGateway,
} from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();
const sessionKey = "agent:main:dashboard:conversation-reader";
const peerKey = "agent:main:dashboard:conversation-peer";
const peerLabel = "Repository access review";
const incoming = (id: string, content: string, seq: number) => ({
  role: "assistant",
  content,
  timestamp: 1000 + seq,
  senderSession: { sessionKey: peerKey, agentId: "main", label: peerLabel },
  provenance: { kind: "inter_session", sourceTool: "sessions_send", sourceSessionKey: peerKey },
  __openclaw: { id, seq, runId: "run-" + id, turnBoundary: true },
});
const outgoing =
  "Agreed. Keep the check at the request boundary, preserve existing maintenance behavior, and include a regression for each affected entry point. I will verify the final changes against the original report before handing them back.";
const messages = [
  {
    role: "user",
    content: "Compare the findings with the other session.",
    timestamp: 1000,
    __openclaw: { id: "request", seq: 1 },
  },
  incoming(
    "first",
    "I checked the repository access paths. The same permission decision needs to apply to session creation, project selection, and background work. The report should distinguish verified behavior from follow-up questions so that each fix stays narrowly scoped.",
    2,
  ),
  incoming(
    "second",
    "The project picker also needs coverage.\nExisting maintenance tasks should continue to work without inheriting a new interactive restriction.\nI will verify the existing workflow and its next action.",
    3,
  ),
  {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "parent-send",
        name: "exec",
        arguments: {
          title: "Reply to review session",
          code: "/* Nested tool invocation recorded below. */",
        },
      },
    ],
    timestamp: 1004,
    __openclaw: { id: "parent", seq: 4, runId: "local-run", turnBoundary: true },
  },
  {
    role: "custom",
    customType: "openclaw.nested-tool.v1",
    display: true,
    excludeFromContext: true,
    timestamp: 1005,
    runId: "local-run",
    __openclaw: { id: "nested", seq: 5, runId: "local-run" },
    content: [
      {
        type: "toolCall",
        id: "nested-send",
        name: "sessions_send",
        arguments: { sessionKey: peerKey, message: outgoing, timeoutSeconds: 0 },
        parentToolCallId: "parent-send",
        runId: "local-run",
        timestamp: 1005,
      },
      {
        type: "toolResult",
        role: "toolResult",
        toolCallId: "nested-send",
        toolName: "sessions_send",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "accepted",
              sessionKey: peerKey,
              targetDisposition: "queued",
              delivery: { status: "pending" },
            }),
          },
        ],
        details: { sessionKey: peerKey },
        timestamp: 1006,
      },
    ],
  },
  incoming(
    "last",
    "Confirmed. I will keep those checks together and leave unrelated cleanup out of this change.",
    7,
  ),
];

suite.define(() => {
  it.each([
    { name: "desktop", width: 1280, height: 960, theme: "light" as const },
    { name: "mobile", width: 390, height: 844, theme: "light" as const },
    { name: "dark", width: 1280, height: 960, theme: "dark" as const },
  ])("keeps session conversations readable at $name", async ({ name, width, height, theme }) => {
    const artifacts = createControlUiE2eArtifactDir("session-conversation-" + name);
    await suite.withPage(
      { viewport: { width, height }, colorScheme: theme, locale: "en-US", serviceWorkers: "block" },
      async ({ page }) => {
        await installMockGateway(page, {
          sessionKey,
          sessions: [
            {
              key: sessionKey,
              displayName: "Reviewing repository access",
              kind: "direct",
              updatedAt: 1,
            },
            { key: peerKey, displayName: peerLabel, kind: "direct", updatedAt: 1 },
          ],
          historyMessages: messages,
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const thread = page.locator(".chat-thread");
        await thread.getByText(peerLabel, { exact: true }).first().waitFor();
        const conversation = thread.locator(".chat-session-conversation");
        const received = thread.locator(".chat-session-conversation--incoming");
        const sent = thread.locator(".chat-session-conversation--outgoing");
        const first = received.first();
        const preview = first.locator(".chat-message-disclosure__content");
        await sent.getByText(outgoing, { exact: true }).waitFor();
        await first.getByRole("button", { name: "Show more", exact: true }).waitFor();
        expect(await conversation.count()).toBe(4);
        expect(await received.count()).toBe(3);
        expect(await sent.count()).toBe(1);
        expect(await thread.locator(".chat-session-activity").count()).toBe(0);
        expect(await conversation.locator("a[data-session-key]").count()).toBe(4);
        expect(await page.locator("html").getAttribute("data-theme-resolved")).toBe(theme);
        const geometry = await conversation.evaluateAll((elements) =>
          elements.map((element) => {
            const row = element.getBoundingClientRect();
            const bubble = element.querySelector(".chat-bubble")!;
            const box = bubble.getBoundingClientRect();
            const style = getComputedStyle(bubble);
            return {
              left: box.left,
              top: row.top,
              bottom: row.bottom,
              right: box.right,
              direction: element.classList.contains("chat-session-conversation--outgoing")
                ? "outgoing"
                : "incoming",
              border: [
                style.borderTopWidth,
                style.borderRightWidth,
                style.borderBottomWidth,
                style.borderLeftWidth,
              ],
              shadow: style.boxShadow,
            };
          }),
        );
        expect(geometry.map((item) => item.direction)).toEqual([
          "incoming",
          "incoming",
          "outgoing",
          "incoming",
        ]);
        // Session messages are agent messages; only the viewer belongs on the right.
        expect(geometry[2]!.left).toBe(geometry[0]!.left);
        for (const [index, item] of geometry.entries()) {
          expect(item.border).toEqual(["0px", "0px", "0px", "0px"]);
          expect(item.shadow).toBe("none");
          expect(item.left).toBeGreaterThanOrEqual(0);
          expect(item.right).toBeLessThanOrEqual(width);
          if (index > 0) {
            expect(item.top).toBeGreaterThanOrEqual(geometry[index - 1]!.bottom);
          }
        }
        const lineBox = () =>
          preview.evaluate((element) => ({
            height: element.getBoundingClientRect().height,
            lineHeight: Number.parseFloat(
              getComputedStyle(element.querySelector(".chat-text")!).lineHeight,
            ),
          }));
        const disclosures = await conversation
          .locator(".chat-message-disclosure")
          .evaluateAll((elements) =>
            elements.map((element) => {
              const content = element.querySelector<HTMLElement>(
                ".chat-message-disclosure__content",
              )!;
              const toggle = element.querySelector<HTMLButtonElement>(
                ".chat-message-disclosure__toggle",
              )!;
              return {
                clipped: content.scrollHeight > content.clientHeight + 1,
                canExpand: !toggle.hidden,
              };
            }),
          );
        for (const disclosure of disclosures) {
          expect(disclosure.canExpand).toBe(disclosure.clipped);
        }
        const collapsed = await lineBox();
        expect(collapsed.height).toBeLessThanOrEqual(collapsed.lineHeight * 2 + 1);
        const frame = await takeControlUiScreenshotFrame(page, thread, [], {
          animations: "disabled",
        });
        await writeFile(path.join(artifacts, "collapsed.png"), frame.png);
        const attribution = await conversation
          .locator(".chat-reply-attribution--forwarded")
          .evaluateAll((rows) =>
            rows.map((row) => {
              const prefix = row.querySelector(":scope > span:not([class])")!;
              const label = row.querySelector(".session-label")!;
              const textBounds = (element: Element) => {
                const range = document.createRange();
                range.selectNodeContents(element);
                return range.getBoundingClientRect();
              };
              const prefixText = textBounds(prefix);
              const labelText = textBounds(label);
              const icon = row.querySelector(".chat-reply-attribution__icon")!;
              const svgBox = icon.querySelector("svg")!.getBoundingClientRect();
              const link = row.querySelector("a.markdown-session-link")!;
              const mark = getComputedStyle(link, "::before");
              const textCenter = prefixText.top + prefixText.height / 2;
              return {
                baselineDelta: labelText.bottom - prefixText.bottom,
                iconCenterDelta: svgBox.top + svgBox.height / 2 - textCenter,
                sourceIconCenterDelta:
                  link.getBoundingClientRect().top +
                  Number.parseFloat(mark.top) +
                  new DOMMatrixReadOnly(mark.transform).m42 +
                  Number.parseFloat(mark.height) / 2 -
                  textCenter,
              };
            }),
          );
        for (const label of attribution) {
          expect(Math.abs(label.baselineDelta)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(label.iconCenterDelta)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(label.sourceIconCenterDelta)).toBeLessThanOrEqual(0.5);
        }
        await first.getByRole("button", { name: "Show more", exact: true }).click();
        await first.getByRole("button", { name: "Show less", exact: true }).waitFor();
        expect((await lineBox()).height).toBeGreaterThan(collapsed.height);
        expect(await sent.getByRole("button", { name: "Show more", exact: true }).count()).toBe(1);
        const expanded = await takeControlUiScreenshotFrame(page, thread, [], {
          animations: "disabled",
        });
        await writeFile(path.join(artifacts, "expanded.png"), expanded.png);
        await first.getByRole("button", { name: "Show less", exact: true }).click();
        await first.getByRole("button", { name: "Show more", exact: true }).waitFor();
        expect((await lineBox()).height).toBe(collapsed.height);
        const second = received.nth(1);
        await second.getByRole("button", { name: "Show more", exact: true }).click();
        const secondContent = second.locator(".chat-message-disclosure__content");
        expect(
          await secondContent.evaluate((element) => element.scrollHeight - element.clientHeight),
        ).toBeLessThanOrEqual(1);
        await second.getByRole("button", { name: "Show less", exact: true }).click();
        await first.locator("a[data-session-key]").click();
        await page.waitForURL((url) => url.pathname.includes("conversation-peer"));
      },
    );
  });
});
