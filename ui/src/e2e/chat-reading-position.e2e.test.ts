import { webkit, type Browser, type BrowserContext, type Locator, type Page } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { waitForTranscriptScrollIdle } from "./chat-flow.test-support.ts";
import { historyMessageCount } from "./chat-history-pagination-probe.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

let webkitBrowser: Browser;
const suite = createControlUiE2eSuite({
  name: "Chat reading position",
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
  "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1";
const engines = ["chromium", "webkit"] as const;
type Engine = (typeof engines)[number];

async function withEngine(
  engine: Engine,
  run: (page: Page) => Promise<void>,
  desktop = false,
): Promise<void> {
  const options = {
    locale: "en-US",
    serviceWorkers: "block" as const,
    reducedMotion: "reduce" as const,
    viewport:
      engine === "chromium" || desktop ? { width: 1000, height: 700 } : { width: 390, height: 844 },
    hasTouch: engine === "webkit" && !desktop,
    userAgent: engine === "webkit" && !desktop ? IPHONE_UA : undefined,
  };
  const context: BrowserContext =
    engine === "chromium"
      ? await suite.newBrowserContext(options)
      : await webkitBrowser.newContext(options);
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    await run(page);
  } finally {
    await (engine === "chromium" ? suite.closeBrowserContext(context) : context.close());
  }
}

const note = (index: number) => ({
  role: index % 2 ? "assistant" : "user",
  content: `Field note ${index}. ${"The survey team logged the site conditions and the next step. ".repeat(3)}`,
  timestamp: 1_800_000_000_000 + index * 1000,
  __openclaw: { id: `note-${index}`, seq: index },
});
const notes = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, offset) => note(from + offset));

const paneOf = (page: Page) => page.locator(".chat-pane-cache__pane--active");
const threadOf = (page: Page) => paneOf(page).locator(".chat-thread");

async function requestOlder(
  page: Page,
  thread: Locator,
  engine: Engine,
  gateway: {
    waitForRequest: (method: string, options: { match: { cursor: string } }) => Promise<unknown>;
  },
): Promise<void> {
  await expect
    .poll(() =>
      thread.evaluate(
        (element) => getComputedStyle(element.querySelector(".chat-thread-inner")!).visibility,
      ),
    )
    .toBe("visible");
  await thread.evaluate((element) => {
    element.scrollTop = 0;
  });
  if (engine === "webkit") {
    // At the top the WebKit frame loop has no distance to scroll. Signal reader intent.
    await waitForTranscriptScrollIdle(thread);
    await thread.press("Home");
  } else {
    await scrollUp(page, thread, engine, 240);
  }
  await gateway.waitForRequest("chat.history", { match: { cursor: "older-notes" } });
}

function topIn(thread: Locator, target: Locator): Promise<number> {
  return target.evaluate((node) => {
    const scroller = node.closest<HTMLElement>(".chat-thread")!;
    return node.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  });
}

async function placeAt(thread: Locator, target: Locator, edge: number): Promise<void> {
  await target.evaluate((node, offset) => {
    const scroller = node.closest<HTMLElement>(".chat-thread")!;
    scroller.scrollTop +=
      node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset;
  }, edge);
  await waitForTranscriptScrollIdle(thread);
}

async function startAgainstScrollProbe(target: Locator): Promise<void> {
  await target.evaluate((node) => {
    const state = { active: true, against: 0, frames: 0, last: Number.NaN };
    (window as unknown as { readingProbe: typeof state }).readingProbe = state;
    const sample = () => {
      if (!state.active) {
        return;
      }
      const top = node.isConnected ? node.getBoundingClientRect().top : Number.NaN;
      if (Number.isFinite(top) && Number.isFinite(state.last)) {
        state.against = Math.max(state.against, state.last - top);
      }
      state.last = top;
      state.frames++;
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}

async function stopAgainstScrollProbe(page: Page): Promise<{ against: number; frames: number }> {
  return page.evaluate(() => {
    const state = (
      window as unknown as { readingProbe: { active: boolean; against: number; frames: number } }
    ).readingProbe;
    state.active = false;
    return { against: state.against, frames: state.frames };
  });
}

async function scrollUp(
  page: Page,
  thread: Locator,
  engine: Engine,
  distance: number,
): Promise<void> {
  if (engine === "webkit") {
    await thread.evaluate(async (element, total) => {
      const frame = () => new Promise(requestAnimationFrame);
      for (let moved = 0; moved < total && element.scrollTop > 0; moved += 24) {
        element.scrollTop -= 24;
        await frame();
      }
    }, distance);
  } else {
    await thread.hover();
    for (let moved = 0; moved < distance; moved += 120) {
      await page.mouse.wheel(0, -120);
      await page.waitForTimeout(30);
    }
  }
}

function pagedHistory(recent: readonly unknown[], older: readonly unknown[]) {
  const total = recent.length + older.length;
  return {
    heldMethods: ["chat.history"],
    methodResponses: {
      "chat.startup": {
        messages: recent,
        hasMore: true,
        nextOffset: recent.length,
        olderCursor: "older-notes",
        totalMessages: total,
        sessionId: "reading-position",
        verboseLevel: "off",
      },
      "chat.history": {
        messages: [...older, ...recent],
        hasMore: false,
        totalMessages: total,
        sessionId: "reading-position",
      },
    },
  };
}

const diagram =
  "flowchart TD\nA[Draft] --> B[Review]\nB --> C[Build]\nC --> D[Ship]\nD --> E[Measure]";
const marker = "Reader text below the diagram.";

suite.define(() => {
  it.each(
    engines.flatMap((engine) =>
      (["newest message", "earlier message"] as const).map((place) => [engine, place] as const),
    ),
  )("returns to the same place after visiting another page (%s, %s)", async (engine, place) => {
    await withEngine(
      engine,
      async (page) => {
        const gateway = await installMockGateway(page, { historyMessages: notes(1, 60) });
        await page.goto(suite.server.baseUrl + "chat");
        await page.addStyleTag({ content: ".chat-thread > * { container-type: inline-size; }" });
        const thread = threadOf(page);
        await thread.getByText("Field note 60.", { exact: false }).waitFor();
        await waitForTranscriptScrollIdle(thread);
        const reading = place === "earlier message";
        if (reading) {
          await scrollUp(page, thread, engine, 2400);
          await waitForTranscriptScrollIdle(thread);
        }
        const visibleNote = await thread.evaluate((element) => {
          const top = element.getBoundingClientRect().top;
          return [...element.querySelectorAll(".chat-text")]
            .find((node) => node.getBoundingClientRect().top >= top)!
            .textContent!.match(/Field note \d+\./u)![0];
        });
        const target = thread.getByText(visibleNote, { exact: false });
        const before = await topIn(thread, target);

        await page.getByRole("button", { name: "People", exact: true }).click();
        await page.getByRole("heading", { name: "Activity", exact: true }).waitFor();
        await page.locator(".chat-thread").waitFor({ state: "hidden" });
        await gateway.setHistoryMessages(notes(1, 61));
        await gateway.emitGatewayEvent("session.message", {
          sessionKey: "agent:main:main",
          messageId: "note-61",
          messageSeq: 61,
          message: note(61),
        });
        await expect
          .poll(() => historyMessageCount(page.locator(".chat-pane-cache__pane")))
          .toBe(61);
        const requests = (await gateway.getRequests("chat.history")).length;
        const furthestFromEnd = page.locator(".chat-thread").evaluate(
          (element) =>
            new Promise<number>((resolve) => {
              const distances: number[] = [];
              const painted = new MessageChannel();
              const nextFrame = () =>
                requestAnimationFrame(() =>
                  element.clientHeight ? painted.port2.postMessage(null) : nextFrame(),
                );
              painted.port1.addEventListener("message", () => {
                distances.push(element.scrollHeight - element.clientHeight - element.scrollTop);
                if (distances.length === 20) {
                  painted.port1.close();
                  resolve(Math.max(...distances));
                } else {
                  nextFrame();
                }
              });
              painted.port1.start();
              nextFrame();
            }),
        );
        await page.getByRole("button", { name: "Sessions", exact: true }).click();
        const openedFromEnd = await furthestFromEnd;
        await waitForTranscriptScrollIdle(thread);

        if (reading) {
          expect(Math.abs((await topIn(thread, target)) - before)).toBeLessThanOrEqual(1);
        } else {
          await thread.locator(".chat-text", { hasText: "Field note 61." }).waitFor();
          expect(openedFromEnd).toBeLessThanOrEqual(1);
          expect(
            await thread.evaluate(
              (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
            ),
          ).toBeLessThanOrEqual(1);
        }
        expect(await gateway.getRequests("chat.history")).toHaveLength(requests);
      },
      true,
    );
  });

  it.each(engines)(
    "keeps the reader still when a diagram above the viewport renders (%s)",
    async (engine) => {
      await withEngine(engine, async (page) => {
        const held = await holdModuleResponse(
          page,
          controlUiE2eBuiltModuleRequest("ui/src/components/markdown-mermaid.tsx"),
        );
        const reading = "The paragraph the reader is on.";
        await installMockGateway(page, {
          historyMessages: [
            ...notes(1, 6),
            {
              role: "assistant",
              content: "```mermaid\n" + diagram + "\n```",
              timestamp: 1_800_000_100_000,
            },
            { role: "assistant", content: reading, timestamp: 1_800_000_101_000 },
            ...notes(10, 20),
          ],
        });
        try {
          await page.goto(suite.server.baseUrl + "chat");
          const thread = threadOf(page);
          await thread.getByText("Field note 20.", { exact: false }).waitFor();
          const text = thread.getByText(reading, { exact: true });
          for (let step = 0; step < 40 && (await text.count()) === 0; step++) {
            await scrollUp(page, thread, engine, 400);
            await waitForTranscriptScrollIdle(thread);
          }
          await held.request;
          await placeAt(thread, text, 60);
          await expect
            .poll(() =>
              text.evaluate((node) => {
                const source = node
                  .closest(".chat-virtual-row")
                  ?.previousElementSibling?.querySelector(".markdown-mermaid");
                const scroller = node.closest<HTMLElement>(".chat-thread")!;
                return source
                  ? source.getBoundingClientRect().bottom <= scroller.getBoundingClientRect().top
                  : true;
              }),
            )
            .toBe(true);
          const before = await topIn(thread, text);
          held.release();
          await page.locator("openclaw-mermaid img").first().waitFor({ state: "attached" });
          await waitForTranscriptScrollIdle(thread);
          expect(Math.abs((await topIn(thread, text)) - before)).toBeLessThanOrEqual(1);
        } finally {
          held.release();
        }
      });
    },
  );

  it.each(
    engines.flatMap((engine) =>
      [40, 105, 180, "just below the top third"].map((edge) => [engine, edge] as const),
    ),
  )("keeps the paragraph below a rendering diagram still (%s, %s)", async (engine, edge) => {
    await withEngine(engine, async (page) => {
      const held = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/components/markdown-mermaid.tsx"),
      );
      await installMockGateway(page, {
        historyMessages: [
          ...notes(1, 8),
          {
            role: "assistant",
            content: "```mermaid\n" + diagram + "\n```\n\n" + marker,
            timestamp: 1_800_000_100_000,
          },
          ...notes(10, 20),
        ],
      });
      try {
        await page.goto(suite.server.baseUrl + "chat");
        const thread = threadOf(page);
        await thread.getByText("Field note 20.", { exact: false }).waitFor();
        const text = thread.getByText(marker, { exact: true });
        for (let step = 0; step < 40 && (await text.count()) === 0; step++) {
          await scrollUp(page, thread, engine, 400);
          await waitForTranscriptScrollIdle(thread);
        }
        await held.request;
        if (typeof edge === "number") {
          await placeAt(thread, text, edge);
          expect(Math.abs((await topIn(thread, text)) - edge)).toBeLessThan(2);
        } else {
          const third = await thread.evaluate((element) => element.clientHeight / 3);
          await placeAt(thread, thread.locator(".markdown-mermaid").first(), third + 8);
        }
        const before = await topIn(thread, text);
        held.release();
        await page.locator("openclaw-mermaid img").first().waitFor({ state: "attached" });
        await waitForTranscriptScrollIdle(thread);
        expect(Math.abs((await topIn(thread, text)) - before)).toBeLessThanOrEqual(1);
      } finally {
        held.release();
      }
    });
  });

  it.each(engines)(
    "keeps the visible message still when older history lands at rest (%s)",
    async (engine) => {
      await withEngine(engine, async (page) => {
        const gateway = await installMockGateway(page, pagedHistory(notes(41, 80), notes(1, 40)));
        await page.goto(suite.server.baseUrl + "chat");
        const thread = threadOf(page);
        await thread.getByText("Field note 80.", { exact: false }).waitFor();
        const target = thread.getByText("Field note 43.", { exact: false });
        await requestOlder(page, thread, engine, gateway);
        await placeAt(thread, target, 160);
        const before = await topIn(thread, target);
        await gateway.resolveDeferred("chat.history");
        await expect.poll(() => historyMessageCount(paneOf(page))).toBe(80);
        await waitForTranscriptScrollIdle(thread);
        expect(Math.abs((await topIn(thread, target)) - before)).toBeLessThanOrEqual(1);
      });
    },
  );

  it("keeps the message being read when older history merges its row", async () => {
    const engine = "chromium";
    await withEngine(engine, async (page) => {
      const peer = (index: number) => ({
        ...note(index),
        role: "assistant",
        provenance: {
          kind: "inter_session",
          sourceTool: "sessions_send",
          sourceSessionKey: "agent:main:survey",
        },
        senderSession: { sessionKey: "agent:main:survey", agentId: "main" },
        __openclaw: { id: `note-${index}`, seq: index, runId: `survey-${index}` },
      });
      const gateway = await installMockGateway(
        page,
        pagedHistory([peer(41), ...notes(42, 80)], [...notes(1, 39), peer(40)]),
      );
      await page.goto(suite.server.baseUrl + "chat");
      const thread = threadOf(page);
      await thread.getByText("Field note 80.", { exact: false }).waitFor();
      await waitForTranscriptScrollIdle(thread);
      const target = thread.getByText("Field note 41.", { exact: false });
      await requestOlder(page, thread, engine, gateway);
      await placeAt(thread, target, 60);
      const before = await topIn(thread, target);
      await gateway.resolveDeferred("chat.history");
      await expect.poll(() => historyMessageCount(paneOf(page))).toBe(80);
      await waitForTranscriptScrollIdle(thread);
      expect(Math.abs((await topIn(thread, target)) - before)).toBeLessThanOrEqual(1);
    });
  });

  it("keeps the tool row being read when older history merges its activity", async () => {
    const engine = "chromium";
    await withEngine(engine, async (page) => {
      const tool = (index: number, names: readonly string[]) =>
        names.flatMap((name, call) => [
          {
            role: "assistant",
            content: [{ type: "toolCall", id: `${name}-${index}`, name }],
            timestamp: 1_800_000_000_000 + index * 1000 + call * 10,
            __openclaw: {
              id: `call-${index}-${call}`,
              seq: index + call / 100,
              runId: `survey-${index}`,
            },
          },
          {
            role: "toolResult",
            toolCallId: `${name}-${index}`,
            toolName: name,
            content: "Ready.",
            timestamp: 1_800_000_000_000 + index * 1000 + call * 10 + 5,
            __openclaw: {
              id: `result-${index}-${call}`,
              seq: index + call / 100 + 0.005,
              runId: `survey-${index}`,
            },
          },
        ]);
      const gateway = await installMockGateway(
        page,
        pagedHistory(
          [
            ...tool(41, [
              "read",
              "write",
              "exec",
              "web_search",
              "web_fetch",
              "browser",
              "edit",
              "process",
            ]),
            ...notes(42, 80),
          ],
          [...notes(1, 39), ...tool(40, ["read"])],
        ),
      );
      await page.goto(suite.server.baseUrl + "chat");
      const thread = threadOf(page);
      await thread.getByText("Field note 80.", { exact: false }).waitFor();
      await waitForTranscriptScrollIdle(thread);
      await requestOlder(page, thread, engine, gateway);
      const activity = thread.locator("button.chat-activity-group__summary");
      await activity.click();
      await expect.poll(() => activity.getAttribute("aria-expanded")).toBe("true");
      await waitForTranscriptScrollIdle(thread);
      await thread.evaluate((element) => {
        element.scrollTop += 20;
      });
      await waitForTranscriptScrollIdle(thread);
      const reader = thread.getByText("Field note 42.", { exact: false });
      const before = await topIn(thread, reader);
      await gateway.resolveDeferred("chat.history");
      await expect.poll(() => historyMessageCount(paneOf(page))).toBe(96);
      await waitForTranscriptScrollIdle(thread);
      expect(Math.abs((await topIn(thread, reader)) - before)).toBeLessThanOrEqual(1);
    });
  });

  it.each(engines)(
    "shows an older page that lands in a chat that still fits (%s)",
    async (engine) => {
      await withEngine(engine, async (page) => {
        const gateway = await installMockGateway(page, pagedHistory(notes(2, 2), notes(1, 1)));
        await page.goto(suite.server.baseUrl + "chat");
        const thread = threadOf(page);
        await thread.getByText("Field note 2.", { exact: false }).waitFor();
        await waitForTranscriptScrollIdle(thread);
        const requested = gateway.waitForRequest("chat.history", {
          match: { cursor: "older-notes" },
        });
        await thread.hover();
        for (let step = 0; step < 4; step++) {
          await page.mouse.wheel(0, -120);
          await page.waitForTimeout(60);
        }
        await requested;
        await gateway.resolveDeferred("chat.history");
        await expect.poll(() => historyMessageCount(paneOf(page))).toBe(2);
        await waitForTranscriptScrollIdle(thread);
        const older = thread.locator('.chat-virtual-row[data-index="0"]');
        await expect.poll(() => older.textContent()).toContain("Field note 1.");
        const top = await topIn(thread, older);
        expect(top).toBeGreaterThanOrEqual(0);
        expect(top).toBeLessThan(await thread.evaluate((element) => element.clientHeight));
      });
    },
  );

  it.each(engines)(
    "never moves text against an upward scroll while older history lands (%s)",
    async (engine) => {
      await withEngine(engine, async (page) => {
        const gateway = await installMockGateway(page, pagedHistory(notes(81, 160), notes(1, 80)));
        await page.goto(suite.server.baseUrl + "chat");
        const thread = threadOf(page);
        await thread.getByText("Field note 160.", { exact: false }).waitFor();
        const target = thread.getByText("Field note 84.", { exact: false });
        await requestOlder(page, thread, engine, gateway);
        await placeAt(thread, target, 300);
        await startAgainstScrollProbe(target);
        const scrolling = scrollUp(page, thread, engine, 600);
        await page.waitForTimeout(120);
        await gateway.resolveDeferred("chat.history");
        await scrolling;
        await waitForTranscriptScrollIdle(thread);
        const probe = await stopAgainstScrollProbe(page);
        expect(probe.frames).toBeGreaterThan(10);
        expect(probe.against).toBeLessThan(2);
      });
    },
  );

  it.each(engines)("keeps a newer reader scroll after older history lands (%s)", async (engine) => {
    await withEngine(engine, async (page) => {
      const gateway = await installMockGateway(page, pagedHistory(notes(41, 80), notes(1, 40)));
      await page.goto(suite.server.baseUrl + "chat");
      const thread = threadOf(page);
      await thread.getByText("Field note 80.", { exact: false }).waitFor();
      const target = thread.getByText("Field note 43.", { exact: false });
      await requestOlder(page, thread, engine, gateway);
      await placeAt(thread, target, 160);
      await gateway.resolveDeferred("chat.history");
      await expect.poll(() => historyMessageCount(paneOf(page))).toBe(80);
      await thread.evaluate((element) => {
        element.scrollTop += 37.5;
      });
      const after = await topIn(thread, target);
      await page.waitForTimeout(600);
      await waitForTranscriptScrollIdle(thread);
      expect(Math.abs((await topIn(thread, target)) - after)).toBeLessThanOrEqual(1);
    });
  });

  it.each(
    engines.flatMap((engine) =>
      (["reply", "tool row"] as const).map((anchor) => [engine, anchor] as const),
    ),
  )(
    "returns to the same reading position after toggling tool calls (%s, %s)",
    async (engine, anchor) => {
      await withEngine(
        engine,
        async (page) => {
          const reply = "The notebook is ready.";
          const run = { __openclaw: { runId: "notebook" } };
          await installMockGateway(page, {
            historyMessages: [
              ...notes(1, 10),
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
              ...notes(11, 20),
            ],
          });
          await page.goto(suite.server.baseUrl + "chat");
          const thread = threadOf(page);
          await thread.getByText("Field note 20.", { exact: false }).waitFor();
          const text = thread.getByText(reply, { exact: true });
          for (let step = 0; step < 40 && (await text.count()) === 0; step++) {
            await scrollUp(page, thread, engine, 400);
            await waitForTranscriptScrollIdle(thread);
          }
          const tool = thread.locator("button.chat-tool-row[aria-expanded]");
          const edge =
            anchor === "tool row"
              ? await thread.evaluate((element) => Math.round(element.clientHeight / 3) - 8)
              : 120;
          await placeAt(thread, anchor === "tool row" ? tool : text, edge);
          const before = await topIn(thread, text);
          const trigger = page.getByRole("button", { name: /^Actions for / });
          for (const shown of [false, true]) {
            await trigger.click();
            await page.getByRole("menuitem", { name: "View", exact: true }).click();
            await page.getByRole("menuitemcheckbox", { name: "Tool calls", exact: true }).click();
            await trigger.click();
            await expect.poll(() => thread.locator(".chat-tool-row").count()).toBe(Number(shown));
            await waitForTranscriptScrollIdle(thread);
            if (shown && anchor === "tool row") {
              expect(Math.abs((await topIn(thread, tool)) - edge)).toBeLessThanOrEqual(1);
            } else {
              expect(Math.abs((await topIn(thread, text)) - before)).toBeLessThanOrEqual(1);
            }
          }
        },
        true,
      );
    },
  );
});
