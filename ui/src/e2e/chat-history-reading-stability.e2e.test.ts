import { webkit, type Browser, type BrowserContext } from "playwright";
import { expect, it } from "vitest";
import {
  controlUiE2eWaitTimeoutMs,
  controlUiSessionUrl,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { chatMessage } from "./chat-flow.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

let webkitBrowser: Browser;
const suite = createControlUiE2eSuite({
  name: "Chat history reading stability",
  resources: {
    async run() {
      webkitBrowser = await webkit.launch({ headless: true });
    },
    async close() {
      await webkitBrowser?.close();
    },
  },
});

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";
const LOADED = 190;
const MAX_READING_SHIFT_PX = 2;

function answer(seq: number): string {
  const parts = [`Answer ${seq}.`];
  for (let index = 0; index < 1 + ((seq * 7) % 9); index++) {
    parts.push(
      `Paragraph ${index} of answer ${seq}. ${"The reader keeps this sentence in view. ".repeat(2 + ((seq + index) % 6))}`,
    );
    if ((seq + index) % 5 === 0) {
      parts.push("```ts\n" + "const value = compute(input);\n".repeat(4 + (index % 6)) + "```");
    }
  }
  return parts.join("\n\n");
}

function message(seq: number) {
  const user = seq % 2 === 1;
  return {
    __openclaw: { id: `reading-${seq}`, seq },
    role: user ? "user" : "assistant",
    content: [{ type: "text", text: user ? `Question ${seq}?` : answer(seq) }],
    timestamp: 1_800_000_000_000 + seq * 1000,
  };
}

suite.define(() => {
  it("accepts queued composer input while WebKit positions a newly opened transcript", async () => {
    const main = "agent:main:main";
    const other = "agent:main:dashboard:other";
    const draft = "Draft typed while opening Main";
    const context = await webkitBrowser.newContext(createControlUiE2eContextOptions());
    try {
      const page = await context.newPage();
      await installMockGateway(page, {
        sessionKey: other,
        sessions: [
          { key: main, label: "Main session", kind: "direct", hasMessages: true },
          { key: other, label: "Another conversation", kind: "direct", hasMessages: true },
        ],
        sessionTranscripts: {
          [main]: {
            messages: Array.from({ length: 72 }, (_, index) => ({
              ...message(index + 1),
              content: [{ type: "text", text: `Main message ${index + 1}` }],
            })),
          },
          [other]: {
            messages: [chatMessage("assistant", "Already reading another conversation.")],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, other));
      await page.getByText("Already reading another conversation.").waitFor();

      const result = await page.evaluate(
        ({ destination, draftText }) =>
          new Promise<{ placements: number; value: string } | null>((resolve) => {
            let rowCount = 0;
            let placements = 0;
            let inputQueued = false;
            const observer = new MutationObserver(() => {
              const pane = document.querySelector(".chat-pane-cache__pane--active");
              const transcript = pane?.querySelector<HTMLElement>(".chat-thread-inner");
              const composer = pane?.querySelector<HTMLTextAreaElement>(
                ".agent-chat__input textarea",
              );
              const mounted = transcript?.querySelectorAll(".chat-virtual-row").length ?? 0;
              if (
                !mounted ||
                mounted === rowCount ||
                !transcript?.textContent?.includes("Main message") ||
                !composer
              ) {
                return;
              }
              rowCount = mounted;
              if (inputQueued) {
                placements++;
                return;
              }
              inputQueued = true;
              const { port1, port2 } = new MessageChannel();
              port1.addEventListener(
                "message",
                () => {
                  observer.disconnect();
                  clearTimeout(deadline);
                  port1.close();
                  port2.close();
                  composer.focus();
                  document.execCommand("insertText", false, draftText);
                  resolve({ placements, value: composer.value });
                },
                { once: true },
              );
              port1.start();
              port2.postMessage(null);
            });
            const deadline = setTimeout(() => {
              observer.disconnect();
              resolve(null);
            }, 5_000);
            observer.observe(document, { subtree: true, childList: true });
            history.pushState(null, "", destination);
            window.dispatchEvent(new PopStateEvent("popstate"));
          }),
        { destination: controlUiSessionUrl(suite.server.baseUrl, main), draftText: draft },
      );
      expect(result).not.toBeNull();
      expect(result?.value).toBe(draft);
      expect(result!.placements).toBeLessThanOrEqual(4);
      await page.getByText("Main message 72", { exact: true }).waitFor();
      expect(
        await page
          .locator(".chat-pane-cache__pane--active .agent-chat__input textarea")
          .inputValue(),
      ).toBe(draft);
    } finally {
      await context.close();
    }
  });

  it("does not select or paint the gap between turns in WebKit", async () => {
    const first = "Select this message without painting its image or surrounding space.";
    const last = "Selection ends here, with only the conversation text highlighted.";
    const context = await webkitBrowser.newContext(createControlUiE2eContextOptions());
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(controlUiE2eWaitTimeoutMs);
      await installMockGateway(page, {
        historyMessages: [chatMessage("user", first), chatMessage("assistant", last)],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const prompt = page.getByText(first, { exact: true });
      const reply = page.getByText(last, { exact: true });
      await reply.waitFor();
      const gap = await prompt.evaluate((element) => {
        const group = element.closest(".chat-group")!.getBoundingClientRect();
        const row = element.closest(".chat-virtual-row")!.getBoundingClientRect();
        return {
          x: Math.floor(row.left + row.width / 2),
          y: Math.floor((group.bottom + row.bottom) / 2),
        };
      });
      const gapPixels = () => page.screenshot({ clip: { ...gap, width: 8, height: 2 } });
      await page.mouse.move(gap.x, gap.y);
      const neutral = await gapPixels();
      await page.mouse.dblclick(gap.x, gap.y);
      expect(await page.evaluate(() => document.getSelection()?.isCollapsed)).toBe(true);

      const from = (await prompt.boundingBox())!;
      const to = (await reply.boundingBox())!;
      await page.mouse.move(from.x + 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + 20, to.y + to.height / 2, { steps: 8 });
      await page.mouse.up();
      const selected = await page.evaluate(() => document.getSelection()?.toString());
      expect(selected).toContain(first.slice(2));
      expect(selected).toContain(last.slice(0, 2));
      expect(await gapPixels()).toEqual(neutral);
      await page.mouse.click(gap.x, gap.y);
      expect(await page.evaluate(() => document.getSelection()?.isCollapsed)).toBe(true);

      expect(
        await page.evaluate(
          ({ x, y }) => document.elementFromPoint(x, y)?.matches(".chat-virtual-row, .chat-group"),
          gap,
        ),
      ).toBe(true);
      await page.mouse.move(gap.x, gap.y);
      await page.mouse.down();
      await page.mouse.move(from.x + 2, from.y + from.height / 2, { steps: 8 });
      await page.mouse.up();
      expect(await page.evaluate(() => document.getSelection()?.toString().trim())).toContain(
        "this message without painting",
      );
    } finally {
      await context.close();
    }
  });

  it("selects list text without selecting or painting the space between items in WebKit", async () => {
    const context = await webkitBrowser.newContext(createControlUiE2eContextOptions());
    try {
      const page = await context.newPage();
      await installMockGateway(page, {
        historyMessages: [
          chatMessage(
            "assistant",
            "Here are the two items for the checklist:\n\n- **First** item.\n- **Second** item.",
          ),
        ],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const items = page.locator(".chat-text li");
      await items.last().waitFor();
      const first = (await items.first().boundingBox())!;
      const second = (await items.last().boundingBox())!;
      const x = first.x + 12;
      const y = Math.floor(second.y - 1);
      const selection = () => page.evaluate(() => document.getSelection()?.toString());
      await page.mouse.dblclick(x, y);
      expect.soft(await selection(), "blank spacing is not a word").toBe("");
      await page.mouse.click(x, first.y + first.height / 2);
      await page.keyboard.press("Escape");

      const clip = {
        x: Math.floor(first.x + first.width - 8),
        y: Math.floor(first.y + first.height - 2),
        width: 6,
        height: Math.ceil(second.y + 2) - Math.floor(first.y + first.height - 2),
      };
      const neutral = await page.screenshot({ clip });
      await page.mouse.move(first.x + 1, first.y + first.height / 2);
      await page.mouse.down();
      await page.mouse.move(second.x + second.width - 1, second.y + second.height / 2, {
        steps: 6,
      });
      expect(await selection()).toBe("First item.\nSecond item.");
      expect(await page.screenshot({ clip })).toEqual(neutral);
      await page.mouse.up();
    } finally {
      await context.close();
    }
  });

  it("keeps the first question in place when a prepared page beats the mobile viewport", async () => {
    await suite.withPage(
      { viewport: { width: 400, height: 900 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const history = (first: number, count: number, hasMore: boolean) => ({
          messages: Array.from({ length: count }, (_, index) => {
            const seq = first + index;
            const text =
              seq === 62
                ? Array.from(
                    { length: 120 },
                    (_section, line) =>
                      `Section ${line}: Follow the north trail along the ridge until you reach the next marker.`,
                  ).join("\n\n")
                : seq % 2
                  ? `Question ${seq}?`
                  : `Answer ${seq}.`;
            return { ...message(seq), content: [{ type: "text", text }] };
          }),
          hasMore,
          ...(hasMore ? { olderCursor: "older-mobile" } : {}),
          totalMessages: 62,
          sessionId: "reading-session",
        });
        const gateway = await installMockGateway(page, {
          sessionKey: "agent:main:main",
          sessions: [{ key: "agent:main:main", sessionId: "reading-session" }],
          methodResponses: {
            "chat.startup": history(55, 8, true),
            "chat.history": history(1, 54, false),
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const thread = page.locator(".chat-pane-cache__pane--active .chat-thread");
        await thread.getByText(/^Section 119:/).waitFor();
        await expect.poll(() => thread.evaluate((el) => el.scrollTop)).toBeGreaterThan(2_000);
        await gateway.deferNext("chat.history");
        await thread.hover();
        await page.mouse.wheel(0, -230);
        await gateway.waitForRequest("chat.history", { match: { cursor: "older-mobile" } });
        await gateway.resolveDeferred("chat.history", history(1, 54, false));
        await page.evaluate(
          () =>
            new Promise((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(resolve));
            }),
        );
        expect((await gateway.getRequests("chat.history")).length).toBe(1);
        const paintedTops = await thread.evaluateHandle((el) => {
          const request = window.requestAnimationFrame.bind(window);
          const cancel = window.cancelAnimationFrame.bind(window);
          const rows = () => [...el.querySelectorAll<HTMLElement>(".chat-virtual-row")];
          const question = () => rows().find((row) => row.textContent?.includes("Question 55?"));
          const awaitingPage = () =>
            question()?.dataset.index === "0" && rows().some((row) => row.dataset.index === "6");
          const held = new Map<number, number>();
          window.requestAnimationFrame = (callback) => {
            let id = 0;
            const run = (time: number) => {
              if (awaitingPage()) {
                held.set(id, request(run));
                return;
              }
              held.delete(id);
              callback(time);
            };
            id = request(run);
            return id;
          };
          window.cancelAnimationFrame = (id) => {
            cancel(held.get(id) ?? id);
            held.delete(id);
          };
          const tops: (number | null)[] = [];
          const afterPaint = new MessageChannel();
          afterPaint.port1.addEventListener("message", () => {
            const row = question();
            if (tops.length || row?.dataset.index === "54") {
              tops.push(
                row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : null,
              );
            }
          });
          afterPaint.port1.start();
          const watch = () => {
            afterPaint.port2.postMessage(null);
            request(watch);
          };
          request(watch);
          return tops;
        });
        await page.mouse.wheel(0, -1_000_000);
        const first = thread.getByText("Question 55?", { exact: true });
        await expect
          .poll(() =>
            first.evaluate((el) => el.closest<HTMLElement>(".chat-virtual-row")?.dataset.index),
          )
          .toBe("54");
        const line = (await first.boundingBox())!;
        const viewport = (await thread.boundingBox())!;
        expect(line.y).toBeGreaterThanOrEqual(viewport.y);
        expect(line.y).toBeLessThan(viewport.y + 200);
        await expect
          .poll(() => paintedTops.evaluate((tops) => tops.length))
          .toBeGreaterThanOrEqual(30);
        const tops = await paintedTops.jsonValue();
        expect(tops.filter((top) => top === null || top < 0 || top >= 200)).toEqual([]);
        expect(await gateway.getRequests("chat.history")).toHaveLength(1);
      },
    );
  });

  it.each([
    { engine: "chromium", width: 390 },
    { engine: "webkit", width: 390 },
    { engine: "chromium", width: 1280 },
  ] as const)(
    "keeps loaded older history still while reading upward ($engine, $width px)",
    async ({ engine, width }) => {
      const phone = width < 600;
      const options = {
        viewport: { width, height: phone ? 844 : 900 },
        isMobile: phone && engine === "chromium",
        hasTouch: phone,
        userAgent: phone ? IPHONE_UA : undefined,
        locale: "en-US",
        serviceWorkers: "block" as const,
      };
      const context: BrowserContext =
        engine === "chromium"
          ? await suite.newBrowserContext(options)
          : await webkitBrowser.newContext(options);
      try {
        const page = await context.newPage();
        const history = (first: number, count: number, hasMore: boolean) => ({
          messages: Array.from({ length: count }, (_, index) => message(first + index)),
          hasMore,
          nextOffset: hasMore ? count : LOADED,
          ...(hasMore ? { olderCursor: "older-reading" } : {}),
          totalMessages: LOADED,
          sessionId: "reading-session",
        });
        const gateway = await installMockGateway(page, {
          sessionKey: "agent:main:main",
          sessions: [{ key: "agent:main:main", sessionId: "reading-session" }],
          deferredRequests: [{ method: "chat.history", match: { cursor: "older-reading" } }],
          methodResponses: {
            "chat.startup": history(161, 30, true),
            "chat.history": history(1, 160, false),
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const thread = page.locator(".chat-pane-cache__pane--active .chat-thread");
        await thread.getByText(/^Answer 190\./).waitFor();
        await expect
          .poll(() =>
            thread.evaluate((element) => {
              const inner = element.querySelector(".chat-thread-inner");
              return (
                element.clientHeight > 0 &&
                element.scrollHeight > element.clientHeight &&
                Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop) <= 2 &&
                inner !== null &&
                getComputedStyle(inner).visibility === "visible"
              );
            }),
          )
          .toBe(true);
        const firstLine = thread.getByText("Question 161?", { exact: true });
        if (engine === "webkit") {
          await thread.press("Home");
        } else {
          await thread.hover();
          expect(await gateway.getRequests("chat.history")).toEqual([]);
          await page.mouse.wheel(0, -230);
          await gateway.waitForRequest("chat.history", { match: { cursor: "older-reading" } });
          expect(await thread.evaluate((element) => element.scrollTop)).toBeGreaterThan(1_200);
          await page.mouse.wheel(0, -(await thread.evaluate((element) => element.scrollHeight)));
        }
        await expect.poll(() => thread.evaluate((element) => element.scrollTop)).toBe(0);
        await firstLine.waitFor();
        const firstLineBefore = (await firstLine.boundingBox())!;
        await gateway.resolveDeferred("chat.history", undefined, {
          match: { cursor: "older-reading" },
        });
        await expect
          .poll(() =>
            thread.evaluate((element) => {
              const pane = element.closest(".chat-pane-cache__pane--active") as HTMLElement & {
                state: { chatMessages: unknown[] };
              };
              const prefixCommitted = [
                ...element.querySelectorAll<HTMLElement>(".chat-bubble[data-message-id]"),
              ].some((bubble) => {
                const match = /(?:Question|Answer) (\d+)[?.]/.exec(bubble.textContent ?? "");
                const sequence = match ? Number(match[1]) : 0;
                return (
                  sequence >= 161 &&
                  Number(bubble.closest<HTMLElement>(".chat-virtual-row")?.dataset.index) ===
                    sequence - 1
                );
              });
              return {
                messageCount: pane.state.chatMessages.length,
                prefixCommitted,
                readingRunwayReady: element.scrollTop > 240 * 24,
              };
            }),
          )
          .toEqual({ messageCount: LOADED, prefixCommitted: true, readingRunwayReady: true });
        expect(await gateway.getRequests("chat.history")).toHaveLength(1);
        await page.evaluate(async () => {
          await document.fonts.ready;
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
        });
        expect(
          Math.abs((await firstLine.boundingBox())!.y - firstLineBefore.y),
        ).toBeLessThanOrEqual(MAX_READING_SHIFT_PX);
        const frames = await thread.evaluate(async (element, maxShift) => {
          const pane = element.closest(".chat-pane-cache__pane--active") as HTMLElement & {
            state: { chatMessages: unknown[] };
          };
          const nextFrame = () => new Promise(requestAnimationFrame);
          const wait = (ms: number) =>
            new Promise<void>((resolve) => {
              setTimeout(resolve, ms);
            });
          const numeric = (raw: string | null | undefined) => {
            const parsed = Number.parseFloat(raw ?? "");
            return Number.isFinite(parsed) ? parsed : null;
          };
          const layout = (node: HTMLElement | null) => {
            if (!node) {
              return null;
            }
            const style = getComputedStyle(node);
            let translation: { x: number; y: number } | null = null;
            try {
              const matrix = new DOMMatrixReadOnly(
                style.transform === "none" ? "" : style.transform,
              );
              translation = { x: matrix.m41, y: matrix.m42 };
            } catch {}
            return {
              height: node.getBoundingClientRect().height,
              inlineMarginTop: numeric(node.style.marginTop),
              marginTop: numeric(style.marginTop),
              top: numeric(style.top),
              translation,
            };
          };
          const snapshot = () => {
            const inner = element.querySelector<HTMLElement>(".chat-thread-inner");
            return {
              time: performance.now(),
              count: pane.state.chatMessages.length,
              scrollTop: element.scrollTop,
              clientHeight: element.clientHeight,
              scrollHeight: element.scrollHeight,
              maximumOffset: Math.max(0, element.scrollHeight - element.clientHeight),
              innerVisible: inner ? getComputedStyle(inner).visibility === "visible" : null,
              inner: layout(inner),
              mountedRows: element.querySelectorAll(".chat-virtual-row").length,
              mountedBubbles: element.querySelectorAll(".chat-bubble[data-message-id]").length,
              fonts: document.fonts.status,
            };
          };
          const boundaries = [{ stage: "measurement-entry", geometry: snapshot() }];
          const composer = pane.querySelector(".agent-chat__composer-shell");
          const sampleBubbles = () => {
            const viewport = element.getBoundingClientRect();
            const bottom = Math.min(
              viewport.bottom,
              composer?.getBoundingClientRect().top ?? Infinity,
            );
            const bubbles = new Map<
              string,
              { top: number; paintedFrom: number | null; bubble: HTMLElement }
            >();
            for (const bubble of element.querySelectorAll<HTMLElement>(
              ".chat-bubble[data-message-id]",
            )) {
              if (
                !bubble.checkVisibility({
                  contentVisibilityAuto: true,
                  opacityProperty: true,
                  visibilityProperty: true,
                })
              ) {
                continue;
              }
              const rect = bubble.getBoundingClientRect();
              const row = bubble.closest<HTMLElement>(".chat-virtual-row")!;
              const box = row.getBoundingClientRect();
              const start = Math.max(rect.top, box.top, viewport.top);
              const painted =
                Math.min(rect.right, viewport.right) > Math.max(rect.left, viewport.left) &&
                Math.min(rect.bottom, box.bottom, bottom) > start;
              bubbles.set(bubble.dataset.messageId!, {
                top: rect.top,
                paintedFrom: painted ? start : null,
                bubble,
              });
            }
            return { bubbles, bottom };
          };
          const residuals: number[] = [];
          const samples = [];
          let previous = sampleBubbles();
          let comparableFrames = 0;
          const unexpectedlyLost = new Set<string>();
          for (let frame = 0; frame < 240 && element.scrollTop > 0; frame++) {
            const before = element.scrollTop;
            const requested = before - 24;
            element.scrollTop -= 24;
            const immediate = element.scrollTop;
            const readerDelta = before - element.scrollTop;
            await nextFrame();
            await wait(0);
            const current = sampleBubbles();
            let sharedPaint = false;
            let watched:
              | { bubble: HTMLElement; previous: number; top: number; residual: number }
              | undefined;
            for (const [id, prior] of previous.bubbles) {
              if (prior.paintedFrom === null) {
                continue;
              }
              const next = current.bubbles.get(id);
              if (next && next.paintedFrom !== null) {
                sharedPaint = true;
              } else if (prior.paintedFrom + readerDelta < current.bottom - maxShift) {
                unexpectedlyLost.add(id);
              }
              if (next) {
                const residual = Math.abs(next.top - prior.top - readerDelta);
                if (!watched || residual > watched.residual) {
                  watched = { bubble: next.bubble, previous: prior.top, top: next.top, residual };
                }
              }
            }
            if (sharedPaint) {
              comparableFrames++;
            }
            if (watched) {
              residuals.push(watched.residual);
            }
            const watchedBubble = watched?.bubble;
            const fixtureIndex = /(?:Question|Answer) (\d+)[?.]/.exec(
              watchedBubble?.textContent ?? "",
            );
            samples.push({
              frame,
              before,
              requested,
              immediate,
              painted: element.scrollTop,
              readerDelta,
              watchedPreviousTop: watched?.previous ?? null,
              watchedPaintedTop: watched?.top ?? null,
              residual: watched?.residual ?? null,
              watchedFixtureIndex: fixtureIndex ? Number(fixtureIndex[1]) : null,
              watchedVirtualRowIndex: numeric(
                watchedBubble?.closest<HTMLElement>(".chat-virtual-row")?.dataset.index,
              ),
              geometry: snapshot(),
            });
            previous = current;
          }
          return {
            count: pane.state.chatMessages.length,
            comparableFrames,
            unexpectedlyLost: [...unexpectedlyLost],
            residuals,
            diagnostic: { boundaries, samples },
          };
        }, MAX_READING_SHIFT_PX);
        console.info(
          "history-reading-geometry",
          JSON.stringify({ engine, width, ...frames.diagnostic }),
        );
        expect(frames.count).toBe(LOADED);
        expect(
          frames.comparableFrames,
          "frame pairs with a message painted in both",
        ).toBeGreaterThan(200);
        expect(
          frames.residuals.filter((residual) => residual > MAX_READING_SHIFT_PX),
          "visible messages must only move with the reader",
        ).toEqual([]);
        expect(frames.unexpectedlyLost, "reader motion must explain messages leaving view").toEqual(
          [],
        );
      } finally {
        await (engine === "chromium" ? suite.closeBrowserContext(context) : context.close());
      }
    },
  );
});
