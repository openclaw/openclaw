import { webkit, type Browser, type BrowserContext } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  chatThreadDistanceFromBottom,
  waitForTranscriptScrollIdle,
} from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

let webkitBrowser: Browser;
const suite = createControlUiE2eSuite({
  name: "Chat scroll through settled tool rows",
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
const topics = [
  "Review the command output and explain the next step.",
  "Can you compare the two approaches?",
  "Walk through this change in plain language.",
  "Show the relevant files and what you found.",
  "What should we check before continuing?",
];
const prose = [
  "The current implementation reads the saved state, checks the requested operation, and returns the result to the caller.",
  "A restart should preserve the work that has already completed. The next operation can then continue from the recorded position.",
  "The command completed successfully. The remaining question is whether the visible result matches the original request.",
  "The output shows three independent stages: loading the configuration, preparing the workspace, and running the selected action.",
];

function history() {
  const messages: Record<string, unknown>[] = [];
  const add = (role: string, content: unknown[], extra: Record<string, unknown> = {}) =>
    messages.push({ role, content, timestamp: 1794500000000 + messages.length * 1000, ...extra });
  const text = (value: string) => ({ type: "text", text: value });
  for (let turn = 0; turn < 280; turn++) {
    const step = turn + 1;
    const runId = `run-${step}`;
    const long = turn % 9 === 0 ? `\n\n${prose[1]!.repeat(4)}` : "";
    add("user", [text(`Question ${step}: ${topics[turn % topics.length]}${long}`)]);
    const calls = turn % 2 ? 0 : turn % 11 === 0 ? 18 : turn % 5 === 0 ? 4 : 1;
    for (let call = 0; call < calls; call++) {
      const id = `call-${step}-${call}`;
      const read = call % 4 !== 0;
      add(
        "assistant",
        [
          text(`I'll inspect saved file ${call + 1} for step ${step}.`),
          {
            type: "toolCall",
            id,
            name: read ? "read" : "exec",
            arguments: read
              ? { path: `notes/step-${step}-${call}.md` }
              : { command: `printf 'step ${step} check ${call + 1} complete'` },
          },
        ],
        { stopReason: "toolUse", __openclaw: { runId } },
      );
      const lines = Array.from(
        { length: 8 + ((turn + call) % 20) },
        (_, line) => `Line ${line + 1}: ${prose[line % 4]}`,
      );
      add(
        "toolResult",
        [
          text(
            read
              ? `# Notes for step ${step} check ${call + 1}\n${lines.join("\n")}`
              : `step ${step} check ${call + 1} complete\nchecked ${2 + (turn % 7)} files\nexit 0`,
          ),
        ],
        { toolCallId: id, toolName: read ? "read" : "exec", isError: false, __openclaw: { runId } },
      );
    }
    let answer = `Answer ${step}: ${prose[turn % 4]}\n\n`;
    if (turn % 6 === 0) {
      answer += "| Stage | Result |\n|---|---|\n| Read | Completed |\n| Check | Passed |\n\n";
    }
    if (turn % 5 === 0) {
      answer +=
        "```ts\nconst result = await readSavedState();\nawait continueWork(result);\n```\n\n";
    }
    answer += Array.from({ length: 1 + (turn % 7) }, (_, part) =>
      part % 2
        ? `- ${prose[(turn + part) % 4]}\n- ${prose[(turn + part + 1) % 4]}`
        : prose[(turn + part) % 4]!.repeat(1 + ((turn + part) % 3)),
    ).join("\n\n");
    add("assistant", [text(answer)], { stopReason: "stop", __openclaw: { runId } });
  }
  return messages;
}

type Sample = { top: number; blocks: Record<string, number> };

suite.define(() => {
  it("keeps the reading line covered through fast touch scrolling and reversals", async () => {
    await suite.withPage(
      {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        userAgent: IPHONE_UA,
      },
      async ({ page }) => {
        await installMockGateway(page, { historyMessages: history() });
        await page.goto(suite.server.baseUrl + "chat");
        const thread = page.locator(".chat-pane-cache__pane--active .chat-thread");
        await thread.getByText("Answer 280:", { exact: false }).waitFor();
        await waitForTranscriptScrollIdle(thread);
        const result = await thread.evaluate(async (element) => {
          const touch = new Touch({ identifier: 2, target: element, clientX: 170, clientY: 350 });
          const contact = (type: "touchstart" | "touchend") =>
            element.dispatchEvent(
              new TouchEvent(type, {
                bubbles: true,
                changedTouches: [touch],
                touches: type === "touchstart" ? [touch] : [],
              }),
            );
          const seen = new Set<string>();
          let gaps = 0;
          for (const delta of [-80, -180, -340, -560, 340, -420, 215, 400]) {
            contact("touchstart");
            for (let step = 0; step < 30; step++) {
              if (step === 5) {
                contact("touchend");
              }
              element.scrollTop += delta;
              await new Promise<void>((resolve) => {
                requestAnimationFrame(() => {
                  const view = element.getBoundingClientRect();
                  const row = document
                    .elementsFromPoint(view.left + view.width / 2, view.top + view.height / 2)
                    .find(
                      (node) =>
                        node.classList.contains("chat-virtual-row") &&
                        getComputedStyle(node).opacity !== "0",
                    );
                  if (row) {
                    seen.add(row.getAttribute("data-index") ?? "");
                  } else {
                    gaps++;
                  }
                  setTimeout(resolve, 0);
                });
              });
            }
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 300);
            });
          }
          return { gaps, rows: seen.size };
        });
        expect(result.rows).toBeGreaterThan(30);
        expect(result.gaps).toBe(0);
      },
    );
  });

  it.each([-1, 1])(
    "keeps messages painted when native scrolling runs ahead of a busy page (%i)",
    async (direction) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page, context }) => {
          await installMockGateway(page, { historyMessages: history() });
          await page.goto(suite.server.baseUrl + "chat");
          const thread = page.locator(".chat-pane-cache__pane--active .chat-thread");
          await thread.getByText("Answer 280:", { exact: false }).waitFor();
          await thread.evaluate((element) => {
            element.scrollTop = element.scrollHeight / 2;
          });
          await waitForTranscriptScrollIdle(thread);
          const box = (await thread.boundingBox())!;
          const column = (await thread.locator(".chat-virtual-sizer").boundingBox())!;
          const footer = await page
            .locator(".chat-pane-cache__pane--active .chat-footer")
            .boundingBox();
          const area = {
            x: column.x,
            y: box.y + 8,
            width: column.width,
            height: (footer?.y ?? box.y + box.height) - box.y - 16,
          };
          const before = await thread.evaluate((element) => element.scrollTop);

          const client = await context.newCDPSession(page);
          const frames: { data: string; at: number }[] = [];
          client.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
            frames.push({ data, at: metadata.timestamp! * 1000 });
            void client.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
          });
          await client.send("Page.startScreencast", { format: "png", everyNthFrame: 1 });
          const { from, until, scrolledTo } = await thread.evaluate(async (element, distance) => {
            element.scrollBy({ top: distance, behavior: "smooth" });
            const started = element.scrollTop;
            while (element.scrollTop === started) {
              await new Promise(requestAnimationFrame);
            }
            const stalled = Date.now();
            const deadline = stalled + 1000;
            while (Date.now() < deadline) {
              // Stand in for a page that is rendering, highlighting or collecting garbage.
            }
            await new Promise(requestAnimationFrame);
            return { from: stalled, until: deadline, scrolledTo: element.scrollTop };
          }, direction * 4000);
          await client.send("Page.stopScreencast");
          expect((scrolledTo - before) * direction).toBeGreaterThan(2000);
          const painted = frames.filter(({ at }) => at > from && at < until);
          expect(painted.length).toBeGreaterThan(0);

          const reader = await context.newPage();
          const gaps = await reader.evaluate(
            async ({ images, clip }) => {
              const results: number[] = [];
              for (const data of images) {
                const image = new Image();
                image.src = `data:image/png;base64,${data}`;
                await image.decode();
                const canvas = new OffscreenCanvas(clip.width, clip.height);
                const canvasContext = canvas.getContext("2d")!;
                canvasContext.drawImage(image, -clip.x, -clip.y);
                const {
                  data: pixels,
                  width,
                  height,
                } = canvasContext.getImageData(0, 0, canvas.width, canvas.height);
                let gap = 0;
                let longest = 0;
                for (let y = 0; y < height; y++) {
                  const row = y * width * 4;
                  let ink = false;
                  for (let x = 4; x < width * 4 && !ink; x += 4) {
                    ink = Math.abs(pixels[row + x]! - pixels[row + x - 4]!) > 12;
                  }
                  gap = ink ? 0 : gap + 1;
                  longest = Math.max(longest, gap);
                }
                results.push(longest);
              }
              return results;
            },
            { images: painted.map(({ data }) => data), clip: area },
          );
          expect(
            Math.max(...gaps),
            `Longest empty stretch per frame: ${gaps.join(", ")}`,
          ).toBeLessThan(160);
        },
      );
    },
  );

  it("stays responsive while scrolling slowly past rows it has not measured", async () => {
    await suite.withPage({ viewport: { width: 1915, height: 950 } }, async ({ page }) => {
      const run = { __openclaw: { runId: "long-run" } };
      const steps = Array.from({ length: 600 }, (_, index) => [
        {
          ...run,
          role: "assistant",
          stopReason: "toolUse",
          content: [
            {
              type: "text",
              text: `Step ${index + 1}. ${index % 5 < 2 ? "The command completed." : `${prose[index % 3]} ${prose[3]!.slice(0, 40)}`}`,
            },
            { type: "toolCall", id: `call-${index}`, name: "exec", arguments: { command: "true" } },
          ],
        },
        {
          ...run,
          role: "toolResult",
          toolCallId: `call-${index}`,
          toolName: "exec",
          content: [{ type: "text", text: "exit 0" }],
        },
      ]).flat();
      await installMockGateway(page, {
        historyMessages: [
          { role: "user", content: "Start the long run." },
          ...steps,
          { ...run, role: "assistant", stopReason: "stop", content: "The long run is complete." },
        ],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const thread = page.locator(".chat-pane-cache__pane--active .chat-thread");
      await thread.getByText("The long run is complete.").waitFor();
      await thread.hover();
      for (const position of [0.7, 0.65, 0.6, 0.55, 0.5, 0.45, 0.4]) {
        await thread.evaluate((element, share) => {
          element.scrollTop = element.scrollHeight * share;
        }, position);
        await page.waitForTimeout(500);
        for (let step = 0; step < 100; step++) {
          void page.mouse.wheel(0, step < 50 ? -12 : 12).catch(() => {});
          await page.waitForTimeout(16);
        }
        const responded = await Promise.race([
          thread.evaluate(() => true),
          page.waitForTimeout(5000).then(() => false),
        ]);
        expect(responded, `Scrolling at ${position} of the transcript`).toBe(true);
      }
    });
  });

  it.each([
    { edge: "before the reply", side: "top", inset: 2 },
    { edge: "inside the reply", side: "bottom", inset: 2 },
    { edge: "after the footer", side: "bottom", inset: -2 },
  ] as const)(
    "returns to the same reading position $edge after toggling tool calls",
    async ({ edge, side, inset }) => {
      await suite.withPage(
        { viewport: { width: 1000, height: 600 }, reducedMotion: "reduce" },
        async ({ page }) => {
          const notes = Array.from({ length: 20 }, (_, index) => ({
            role: "user",
            content: `Notebook entry ${index + 1}.`,
          }));
          const reply = "The notebook is ready.";
          const run = { __openclaw: { runId: "notebook" } };
          await installMockGateway(page, {
            historyMessages: [
              ...notes.slice(0, 10),
              {
                ...run,
                role: "assistant",
                content: [{ type: "toolCall", id: "read", name: "read" }],
              },
              {
                ...run,
                role: "toolResult",
                toolCallId: "read",
                toolName: "read",
                content: "Ready.",
              },
              { ...run, role: "assistant", content: reply },
              ...notes.slice(10),
            ],
          });
          await page.goto(suite.server.baseUrl + "chat");
          const thread = page.locator(".chat-pane-cache__pane--active .chat-thread");
          await thread.getByText(notes.at(-1)!.content, { exact: true }).waitFor();
          const text = thread.getByText(reply, { exact: true });
          await thread.press("PageUp");
          await waitForTranscriptScrollIdle(thread);
          const boundary =
            edge === "after the footer"
              ? thread
                  .locator(".chat-group.assistant", { hasText: reply })
                  .locator(".chat-group-footer")
              : edge === "before the reply"
                ? thread.locator(".chat-bubble", { has: page.getByText(reply, { exact: true }) })
                : text;
          await boundary.evaluate(
            (node, placement) => {
              const scroller = node.closest<HTMLElement>(".chat-thread")!;
              scroller.scrollTop +=
                node.getBoundingClientRect()[placement.side] -
                scroller.getBoundingClientRect().top -
                placement.inset;
            },
            { side, inset },
          );
          await waitForTranscriptScrollIdle(thread);
          expect(
            Math.abs(
              (await boundary.evaluate(
                (node, edgeSide) => node.getBoundingClientRect()[edgeSide],
                side,
              )) -
                (await thread.boundingBox())!.y -
                inset,
            ),
          ).toBeLessThanOrEqual(1);
          const reading =
            edge === "before the reply"
              ? text
              : thread.getByText(notes[10]!.content, { exact: true });
          const position = () => reading.evaluate((node) => node.getBoundingClientRect().top);
          const before = await position();

          const trigger = page.getByRole("button", { name: /^Actions for / });
          for (const shown of [false, true]) {
            await trigger.click();
            await page.getByRole("menuitem", { name: "View", exact: true }).click();
            await page.getByRole("menuitemcheckbox", { name: "Tool calls", exact: true }).click();
            await trigger.click();
            await expect.poll(() => thread.locator(".chat-tool-row").count()).toBe(Number(shown));
            await waitForTranscriptScrollIdle(thread);
            expect(Math.abs((await position()) - before)).toBeLessThanOrEqual(1);
          }
        },
      );
    },
  );

  it.each(["chromium", "webkit"] as const)(
    "never moves visible text against an upward scroll (%s)",
    async (engine) => {
      const options = {
        viewport: engine === "webkit" ? { width: 390, height: 844 } : { width: 1280, height: 900 },
        hasTouch: engine === "webkit",
        userAgent: engine === "webkit" ? IPHONE_UA : undefined,
        locale: "en-US",
        serviceWorkers: "block" as const,
      };
      const context: BrowserContext =
        engine === "chromium"
          ? await suite.newBrowserContext(options)
          : await webkitBrowser.newContext(options);
      try {
        const page = await context.newPage();
        await installMockGateway(page, { historyMessages: history() });
        await page.goto(suite.server.baseUrl + "chat");
        await page.getByText("Answer 280:", { exact: false }).waitFor();
        const thread = page.locator(".chat-pane-cache__pane--active .chat-thread");
        await thread.hover({ position: { x: engine === "webkit" ? 200 : 400, y: 250 } });
        await expect.poll(() => chatThreadDistanceFromBottom(page)).toBeLessThanOrEqual(2);
        await waitForTranscriptScrollIdle(thread);
        const start = await thread.evaluate((element) => element.scrollTop);
        expect(start).toBeGreaterThan(5000);
        await thread.evaluate((element) => {
          const ids = new WeakMap<Element, string>();
          const state = { active: true, samples: [] as Sample[] };
          (window as unknown as { scrollSamples: typeof state }).scrollSamples = state;
          const channel = new MessageChannel();
          channel.port1.addEventListener("message", () => {
            const view = element.getBoundingClientRect();
            const footer = element.closest("openclaw-chat-pane")?.querySelector(".chat-footer");
            const footerBox = footer?.getBoundingClientRect();
            const footerTop = footerBox?.height ? footerBox.top : view.bottom;
            const blocks: Record<string, number> = {};
            for (const row of element.querySelectorAll<HTMLElement>(".chat-virtual-row")) {
              const style = getComputedStyle(row);
              if (style.opacity === "0") {
                continue;
              }
              const box = row.getBoundingClientRect();
              const clipped = style.clip.startsWith("rect");
              const bottom = clipped ? box.top + Number(row.dataset.rowSize) : box.bottom;
              const selector = "p, li, pre, tr, h1, h2, h3, h4, .chat-tool-row";
              for (const block of row.querySelectorAll(selector)) {
                const rect = block.getBoundingClientRect();
                let visible =
                  rect.height > 0 &&
                  rect.bottom > Math.max(view.top, box.top) &&
                  rect.top < Math.min(view.bottom, bottom);
                if (visible && rect.bottom > footerTop) {
                  visible = false;
                  const texts = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
                  const range = document.createRange();
                  for (let text = texts.nextNode(); text && !visible; text = texts.nextNode()) {
                    for (const word of (text.textContent ?? "").matchAll(/\S+/g)) {
                      range.setStart(text, word.index);
                      range.setEnd(text, word.index + word[0].length);
                      visible = Array.from(range.getClientRects()).some((textRect) => {
                        const left = Math.max(view.left, box.left, textRect.left);
                        const right = Math.min(view.right, box.right, textRect.right);
                        const top = Math.max(view.top, box.top, textRect.top);
                        const end = Math.min(view.bottom, bottom, textRect.bottom);
                        if (right <= left || end <= top) {
                          return false;
                        }
                        const dx = Math.min(0.5, (right - left) / 2);
                        const dy = Math.min(0.5, (end - top) / 2);
                        return [left + dx, (left + right) / 2, right - dx].some((x) =>
                          [top + dy, (top + end) / 2, end - dy].some((y) => {
                            return !document.elementsFromPoint(x, y).some((candidate) => {
                              if (!footer?.contains(candidate)) {
                                return false;
                              }
                              const paint = getComputedStyle(candidate);
                              return (
                                paint.opacity !== "0" &&
                                (paint.backgroundImage !== "none" ||
                                  paint.backgroundColor !== "rgba(0, 0, 0, 0)")
                              );
                            });
                          }),
                        );
                      });
                      if (visible) {
                        break;
                      }
                    }
                  }
                }
                if (visible) {
                  let id = ids.get(block);
                  if (!id) {
                    id = String(Math.random());
                    ids.set(block, id);
                  }
                  blocks[id] = rect.top;
                }
              }
            }
            state.samples.push({ top: element.scrollTop, blocks });
            if (state.active) {
              requestAnimationFrame(() => channel.port2.postMessage(0));
            }
          });
          channel.port1.start();
          requestAnimationFrame(() => channel.port2.postMessage(0));
        });
        if (engine === "webkit") {
          await thread.evaluate(async (element) => {
            const frame = () => new Promise(requestAnimationFrame);
            const end = Math.max(5000, element.scrollTop - 80_000);
            while (element.scrollTop > end) {
              for (let step = 0; step < 5; step++) {
                element.scrollTop -= 70;
                await frame();
              }
              for (let step = 140; step > 4 && element.scrollTop > end; step *= 0.93) {
                element.scrollTop -= step;
                await frame();
              }
            }
          });
        } else {
          const wheelPhases = [
            [-180, 100],
            [-1100, 100],
          ] as const;
          const travel = wheelPhases.reduce((total, [delta, steps]) => total - delta * steps, 0);
          const end = Math.max(5000, start - travel);
          for (const [delta, steps] of wheelPhases) {
            for (let step = 0; step < steps; step++) {
              if ((await thread.evaluate((element) => element.scrollTop)) <= end) {
                break;
              }
              await page.mouse.wheel(0, delta);
              await page.waitForTimeout(55);
            }
          }
        }
        await page.waitForTimeout(750);
        const result = await page.evaluate(() => {
          const state = (
            window as unknown as { scrollSamples: { active: boolean; samples: Sample[] } }
          ).scrollSamples;
          state.active = false;
          let against = 0;
          for (let index = 1; index < state.samples.length; index++) {
            const before = state.samples[index - 1]!.blocks;
            const after = state.samples[index]!.blocks;
            for (const key of Object.keys(before)) {
              if (key in after) {
                against = Math.max(against, before[key]! - after[key]!);
              }
            }
          }
          return {
            against,
            first: state.samples[0]?.top,
            frames: state.samples.length,
            last: state.samples.at(-1)?.top,
            lowest: Math.min(...state.samples.map((sample) => sample.top)),
          };
        });
        expect(result.frames).toBeGreaterThan(60);
        expect(
          result.lowest,
          `Scroll offsets before sampling, at the first frame, and at the last frame: ${start}, ${result.first}, ${result.last}`,
        ).toBeGreaterThan(0);
        expect(result.lowest).toBeLessThan(start - 5000);
        expect(result.against).toBeLessThan(2);
      } finally {
        await (engine === "chromium" ? suite.closeBrowserContext(context) : context.close());
      }
    },
  );
});
