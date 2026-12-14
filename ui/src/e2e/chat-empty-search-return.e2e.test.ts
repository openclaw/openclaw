import type { Locator } from "playwright";
import { expect as browserExpect } from "playwright/test";
import { expect, it } from "vitest";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { chatDelta, sendChat } from "./chat-flow-fixtures.test-support.ts";
import {
  captureUiProof,
  chatMessage,
  chatThreadDistanceFromBottom,
  controlUiSessionUrl,
  createChatFlowE2eSuite,
  installMockGateway,
  requireString,
  waitForTranscriptScrollIdle,
} from "./chat-flow.test-support.ts";
import { historyMessageCount } from "./chat-history-pagination-probe.test-support.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";

const suite = createChatFlowE2eSuite();
const historyMessages = Array.from({ length: 78 }, (_, index) => {
  const seq = index + 1;
  return chatMessage(
    seq % 2 ? "user" : "assistant",
    `Folio ${seq} · ${seq % 3 ? "meadow" : "orchard"}`,
    {
      __openclaw: { id: `folio-${seq}`, seq },
      timestamp: 1_800_000_000_000 + seq * 1000,
    },
  );
});

function firstVisibleMessage(thread: Locator) {
  return thread.evaluate((element) => {
    const viewport = element.getBoundingClientRect();
    for (const bubble of element.querySelectorAll<HTMLElement>(".chat-bubble[data-entry-id]")) {
      const rect = bubble.getBoundingClientRect();
      if (
        !bubble.closest('[data-prepared-row="true"]') &&
        rect.bottom > viewport.top &&
        rect.top < viewport.bottom
      ) {
        return { id: bubble.dataset.entryId, top: rect.top };
      }
    }
    throw new Error("No visible transcript message");
  });
}

suite.define(() => {
  it("finds a match beyond the next older page after a compact opening", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const history = (start: number, end: number) => ({
        sessionId: "find-session",
        messages: historyMessages.slice(start, end),
        totalMessages: historyMessages.length,
        hasMore: start > 0,
        ...(start > 0 ? { olderCursor: `before-${start}` } : {}),
      });
      const gateway = await installMockGateway(page, {
        sessions: [{ key: "agent:main:main", sessionId: "find-session" }],
        deferredRequests: [{ method: "chat.history", match: { cursor: "before-54" } }],
        methodResponses: {
          "chat.startup": history(54, 78),
          "chat.history": {
            cases: [
              { match: { cursor: "before-54" }, response: history(40, 54) },
              { match: { cursor: "before-40" }, response: history(24, 40) },
              { match: { cursor: "before-24" }, response: history(0, 24) },
            ],
          },
        },
      });
      await page.goto(suite.server.baseUrl + "chat");
      const pane = page.locator(".chat-pane-cache__pane--active");
      await pane.getByText("Folio 78 · orchard", { exact: true }).waitFor();
      await pane.locator(".agent-chat__composer-combobox textarea").press("ControlOrMeta+f");
      const search = pane.getByRole("textbox", { name: "Search loaded messages" });
      await search.waitFor();
      expect(await gateway.getRequests("chat.history")).toHaveLength(0);
      await search.fill("Folio 1 · meadow");
      await gateway.waitForRequest("chat.history", { match: { cursor: "before-54" } });
      await search.press("Escape");
      await gateway.resolveDeferred("chat.history");
      await expect.poll(() => historyMessageCount(pane)).toBe(38);
      await waitForTranscriptScrollIdle(pane.locator(".chat-thread"));
      expect(await gateway.getRequests("chat.history")).toHaveLength(1);
      await pane.locator(".agent-chat__composer-combobox textarea").press("ControlOrMeta+f");
      await search.fill("Folio 1 · meadow");
      await pane.locator('.chat-bubble[data-entry-id="folio-1"]').waitFor();
    });
  });

  it("reveals an older table match while an unrelated reply is streaming", async () => {
    await suite.withPage({ viewport: { width: 600, height: 780 } }, async ({ page }) => {
      const query = "Deployment prod-us-east-1-canary";
      const columns = Array.from({ length: 10 }, (_, i) => `DeploymentRegion${i}`);
      const table = [columns, columns.map(() => "---"), [...columns.slice(1), `**${query}**`]];
      const gateway = await installMockGateway(page, {
        sessions: [{ key: "agent:main:main", sessionId: "find-session" }],
        deferredRequests: [{ method: "chat.history", match: { cursor: "older" } }],
        methodResponses: {
          "chat.startup": {
            sessionId: "find-session",
            messages: historyMessages.slice(-24),
            hasMore: true,
            olderCursor: "older",
            totalMessages: 25,
          },
          "chat.history": {
            sessionId: "find-session",
            messages: [chatMessage("assistant", table.map((row) => row.join(" | ")).join("\n"))],
            hasMore: false,
            totalMessages: 25,
          },
        },
      });
      await page.goto(suite.server.baseUrl + "chat");
      const pane = page.locator(".chat-pane-cache__pane--active");
      await pane.getByText("Folio 78 · orchard", { exact: true }).waitFor();
      const run = await sendChat(page, gateway, "Check the deployment");
      const liveText = "I am checking the latest report.";
      await gateway.emitGatewayEvent(
        "chat",
        chatDelta(requireString(run.idempotencyKey, "run id"), liveText, "main"),
      );
      const reply = pane.locator(".chat-bubble.streaming").getByText(liveText);
      await reply.waitFor();
      await pane.locator(".agent-chat__composer-combobox textarea").press("ControlOrMeta+f");
      await pane.getByRole("textbox", { name: "Search loaded messages" }).fill(query);
      await gateway.waitForRequest("chat.history", { match: { cursor: "older" } });
      await pane.getByText("No matches in the messages loaded so far.").waitFor();
      await gateway.resolveDeferred("chat.history");
      const match = pane.getByRole("cell", { name: query }).getByText(query);
      await browserExpect(match).toBeInViewport({ ratio: 1 });
      await browserExpect(reply).toBeVisible();
    });
  });

  it.each(["message", "folded activity", "moving activity"] as const)(
    "keeps the selected rail result visible after dismissing search (%s)",
    async (kind) => {
      await suite.withPage(
        { viewport: { width: 1600, height: 900 }, reducedMotion: "no-preference" },
        async ({ page }) => {
          const moving = kind === "moving activity";
          const activity = kind !== "message";
          const messages = historyMessages.slice();
          if (activity) {
            const sourceSessionKey = "agent:main:activity-source";
            for (let seq = 24; seq <= (moving ? 29 : 24); seq++) {
              messages[seq - 1] = chatMessage(
                "assistant",
                `Folio ${seq} · orchard` + "\n\nActivity receipt.".repeat(moving ? 12 : 100),
                {
                  timestamp: 1_800_000_000_000 + seq * 1000,
                  provenance: {
                    kind: "inter_session",
                    sourceTool: "sessions_send",
                    sourceSummary: `Verification update ${seq}`,
                    sourceSessionKey,
                  },
                  senderSession: {
                    sessionKey: sourceSessionKey,
                    agentId: "main",
                    label: "Verification session",
                  },
                  __openclaw: {
                    id: `folio-${seq}`,
                    seq,
                    turnBoundary: true,
                    runId: `run-${seq}`,
                  },
                },
              );
            }
          }
          await installMockGateway(page, { historyMessages: messages });
          await page.goto(suite.server.baseUrl + "chat");
          const pane = page.locator(".chat-pane-cache__pane--active");
          const thread = pane.locator(".chat-thread");
          await thread.locator('[data-entry-id="folio-78"]').waitFor();
          await thread.hover();
          await page.mouse.wheel(0, -2300);
          await waitForTranscriptScrollIdle(thread);
          const selected = thread.locator('.chat-bubble[data-entry-id="folio-24"]');
          await browserExpect(selected).not.toBeInViewport();
          await pane.locator(".agent-chat__composer-combobox textarea").press("ControlOrMeta+f");
          const search = pane.getByRole("textbox", { name: "Search loaded messages" });
          await search.fill("orchard");
          await waitForTranscriptScrollIdle(thread);
          const close = pane.getByRole("button", { name: "Close search" });
          const closing =
            moving &&
            close.evaluate(
              (button) =>
                new Promise<void>((resolve) => {
                  const viewportThread = button
                    .closest(".chat-pane-cache__pane--active")!
                    .querySelector(".chat-thread")!;
                  let previousOffset = viewportThread.scrollTop;
                  function closeOnReveal() {
                    const offset = viewportThread.scrollTop;
                    const hasMoved = previousOffset !== offset;
                    previousOffset = offset;
                    const hit = viewportThread.querySelector(
                      '.chat-bubble--reply-target[data-entry-id="folio-24"]',
                    );
                    const box = hit?.getBoundingClientRect();
                    const viewport = viewportThread.getBoundingClientRect();
                    if (
                      box &&
                      hasMoved &&
                      box.bottom > viewport.top &&
                      box.top < viewport.bottom &&
                      Math.abs(box.top - (viewport.top + (viewport.height - box.height) / 2)) > 1
                    ) {
                      (button as HTMLButtonElement).click();
                      resolve();
                    } else {
                      requestAnimationFrame(closeOnReveal);
                    }
                  }
                  requestAnimationFrame(closeOnReveal);
                }),
            );
          await thread
            .locator('[data-position-marker-id="run:run-24"], [data-position-marker-id="folio-24"]')
            .click();
          if (closing) {
            await closing;
          } else {
            await browserExpect(selected).toBeInViewport();
            await waitForTranscriptScrollIdle(thread);
            if (activity) {
              expect(
                await selected.evaluate((bubble) => bubble.getBoundingClientRect().height),
              ).toBeGreaterThan(900);
            }
            await close.click();
          }
          await search.waitFor({ state: "hidden" });
          await waitForTranscriptScrollIdle(thread);
          if (activity) {
            await browserExpect(selected.getByRole("button", { expanded: false })).toBeVisible();
          }
          await browserExpect(
            activity ? selected.getByText("Verification update 24", { exact: true }) : selected,
          ).toBeInViewport();
        },
      );
    },
  );

  it("scrolls to and highlights a match deep inside a closed Markdown section", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 800 } }, async ({ page }) => {
      const log = Array.from(
        { length: 150 },
        (_, index) =>
          `line ${index + 1}: ${index === 74 ? "route/".repeat(50) + "CHECKPOINT_ORCHID" : "steady"}`,
      ).join("\n");
      await installMockGateway(page, {
        historyMessages: [
          chatMessage("user", "Share the diagnostics"),
          chatMessage(
            "assistant",
            `<details>\n<summary>Diagnostic notes</summary>\n\n\`\`\`text\n${log}\n\`\`\`\n\n</details>`,
          ),
        ],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const pane = page.locator(".chat-pane-cache__pane--active");
      const thread = pane.locator(".chat-thread");
      await thread.getByText("Diagnostic notes").waitFor();
      await pane.locator(".agent-chat__composer-combobox textarea").press("ControlOrMeta+f");
      await pane.getByRole("textbox", { name: "Search loaded messages" }).fill("CHECKPOINT_ORCHID");
      await waitForTranscriptScrollIdle(thread);
      await expect
        .poll(() =>
          thread.evaluate((element) => {
            const viewport = element.getBoundingClientRect();
            return Array.from(CSS.highlights.get("openclaw-chat-search") ?? [], (range) => {
              const rect = (range as Range).getBoundingClientRect();
              const code = element.querySelector(".code-block-viewport")!;
              const clip = code.getBoundingClientRect();
              const fade = Number.parseFloat(getComputedStyle(code).scrollPaddingRight);
              return (
                rect.top >= viewport.top &&
                rect.bottom <= viewport.bottom &&
                rect.left >= clip.left &&
                rect.right <= clip.right - fade
              );
            });
          }),
        )
        .toEqual([true]);
    });
  });

  it("reveals a match below the visible rows of a JSON tree", async () => {
    await suite.withPage({ viewport: { width: 1250, height: 900 } }, async ({ page }) => {
      const query = "canary-4821";
      const fields = Object.fromEntries(
        Array.from({ length: 60 }, (_, i) => [`field${i + 1}`, i === 59 ? query : i]),
      );
      await installMockGateway(page, {
        historyMessages: [chatMessage("assistant", "```json\n" + JSON.stringify(fields) + "\n```")],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const pane = page.locator(".chat-pane-cache__pane--active");
      const match = pane
        .locator(".code-block-json-tree")
        .getByText(JSON.stringify(query), { exact: true });
      await match.waitFor();
      await browserExpect(match).not.toBeInViewport();
      await pane.locator(".agent-chat__composer-combobox textarea").press("ControlOrMeta+f");
      await pane.getByRole("textbox", { name: "Search loaded messages" }).fill(query);
      await browserExpect(match).toBeInViewport({ ratio: 1 });
    });
  });

  it.each([
    { query: "before √", panned: false, digit: "" },
    { query: "before √", panned: true, digit: "" },
    { query: "before √8", panned: false, digit: "8" },
  ])("reveals $query (already panned: $panned)", async ({ query, panned, digit }) => {
    await suite.withPage({ viewport: { width: 390, height: 800 } }, async ({ page }) => {
      const label = "Calibrated reference signal for a narrow panel ".repeat(8).trim();
      const sessionId = "find-radical-reveal";
      const key = `agent:main:${sessionId}`;
      const question = "What did the instruments record?";
      const radicand = digit || String.raw`\text{${label}}`;
      await installMockGateway(page, {
        sessionKey: key,
        sessions: [{ key, kind: "direct", label: "Instrument readings", sessionId }],
        historyMessages: [
          chatMessage("user", question),
          chatMessage("assistant", String.raw`before \(\sqrt{${radicand}}\) after`),
        ],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
      await waitForControlUiGatewayReady(page);
      const pane = page.locator(".chat-pane-cache__pane--active");
      const thread = pane.locator(".chat-thread");
      const clip = thread.locator(".markdown-math-inline-group");
      const sign = clip.locator(".mord.sqrt svg");
      const prompt = thread.getByText(question, { exact: true });
      await prompt.waitFor();
      await sign.waitFor({ state: "attached" });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const geometry = () =>
        sign.evaluate((svg) => {
          const viewport = svg.closest(".markdown-math-inline-group")!;
          const left = viewport.getBoundingClientRect().left + viewport.clientLeft;
          const right = left + viewport.clientWidth;
          const ranges = Array.from(CSS.highlights.get("openclaw-chat-search") ?? []).flatMap(
            (range) => (range instanceof Range ? [range] : []),
          );
          const signEdge = svg.getBoundingClientRect().left;
          return {
            signVisible: signEdge >= left && signEdge < right,
            signMarked: ranges.some((range) => range.startContainer === svg.parentElement),
            text: ranges.map((range) => range.toString()).join(""),
            innerTextFits: ranges
              .filter((range) => viewport.contains(range.startContainer) && range.toString())
              .every((range) => {
                const bounds = range.getBoundingClientRect();
                return bounds.left >= left && bounds.right <= right;
              }),
          };
        });
      expect((await geometry()).signVisible).toBe(true);
      if (panned) {
        await clip.hover();
        await page.mouse.wheel(500, 0);
        await expect.poll(async () => (await geometry()).signVisible).toBe(false);
      }
      await pane.locator(".agent-chat__composer-combobox textarea").press("ControlOrMeta+f");
      await pane.getByRole("textbox", { name: "Search loaded messages" }).focus();
      await page.keyboard.insertText(query);
      await prompt.waitFor({ state: "detached" });
      await waitForTranscriptScrollIdle(thread);
      await expect.poll(geometry).toEqual({
        signVisible: true,
        signMarked: true,
        text: `before ${digit}`,
        innerTextFits: true,
      });
    });
  });

  it.each([false, true])("reveals the whole table match (inline equation: %s)", async (math) => {
    await suite.withPage({ viewport: { width: 600, height: 780 } }, async ({ page }) => {
      const headers = Array.from({ length: 10 }, (_, i) => `DeploymentRegion${i}`);
      const query = math ? "Closing balance" : "Deployment prod-us-east-1-canary";
      const value = math
        ? String.raw`\(\frac{${"x+".repeat(35)}\text{Closing balance}}{2}\)`
        : "**Deployment** prod-us-east-1-canary";
      const table = [headers, headers.map(() => "---"), [...headers.slice(1), value]];
      await installMockGateway(page, {
        historyMessages: [
          chatMessage("user", "Compare the regions"),
          chatMessage("assistant", table.map((row) => row.join(" | ")).join("\n")),
        ],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const pane = page.locator(".chat-pane-cache__pane--active");
      const match = math
        ? pane.locator(".katex-html").getByText(query, { exact: true })
        : pane.getByRole("cell", { name: query, exact: true });
      await match.waitFor();
      const tableViewport = pane.locator(".markdown-table__viewport");
      await tableViewport.hover();
      await page.mouse.wheel(125, 0);
      const readColumn = () => tableViewport.evaluate((viewport) => viewport.scrollLeft);
      await expect.poll(readColumn).toBeGreaterThan(0);
      const beforeFind = await readColumn();
      await browserExpect(match).not.toBeInViewport();
      const composer = pane.locator(".agent-chat__composer-combobox textarea");
      const search = pane.getByRole("textbox", { name: "Search loaded messages" });
      await composer.press("ControlOrMeta+f");
      await search.fill(query);
      await expect
        .poll(() =>
          match.evaluate((cell) => {
            const range = document.createRange();
            range.selectNodeContents(cell);
            const phrase = range.getBoundingClientRect();
            const viewport = cell.closest(".markdown-table__viewport")!;
            const bounds = viewport.getBoundingClientRect();
            const style = getComputedStyle(viewport);
            const equation = cell.closest(".markdown-math-inline-group")?.getBoundingClientRect();
            return (
              phrase.left >= bounds.left + (Number.parseFloat(style.scrollPaddingLeft) || 0) &&
              phrase.right <= bounds.right - (Number.parseFloat(style.scrollPaddingRight) || 0) &&
              (!equation || (phrase.left >= equation.left && phrase.right <= equation.right))
            );
          }),
        )
        .toBe(true);
      await search.press("Escape");
      await expect.poll(readColumn).toBe(beforeFind);

      await composer.press("ControlOrMeta+f");
      await search.fill(query);
      await expect.poll(readColumn).toBeGreaterThan(beforeFind);
      const preview = await readColumn();
      await tableViewport.hover();
      await page.mouse.wheel(-100, 0);
      await expect.poll(readColumn).toBeLessThan(preview);
      const chosen = await readColumn();
      await search.press("Escape");
      await search.waitFor({ state: "hidden" });
      await waitForTranscriptScrollIdle(pane.locator(".chat-thread"));
      expect(await readColumn()).toBe(chosen);

      await composer.press("ControlOrMeta+f");
      await search.fill("Compare the regions");
      await tableViewport.waitFor({ state: "detached" });
      await pane.getByRole("button", { name: "Close search" }).click();
      await expect.poll(readColumn).toBe(chosen);
    });
  });

  it("reveals both halves of a Find match in two display equations in one table", async () => {
    await suite.withPage(
      {
        viewport: { width: 560, height: 844 },
        colorScheme: "light",
        deviceScaleFactor: 1,
        reducedMotion: "reduce",
      },
      async ({ page }) => {
        const sessionId = "find-shared-table";
        const key = `agent:main:dashboard:${sessionId}`;
        const question = "What did the instruments record?";
        const labels = ["calibration", "offset"];
        const query = labels.join(" ");
        const terms = Array.from({ length: 36 }, (_, i) => `r_{${i + 1}}`).join("+");
        const content = [
          "| Calibration run | Instrument serial | Equations | Capture window | Sensor location | Report archive |",
          "| --- | --- | --- | --- | --- | --- |",
          String.raw`| field-validation-2026-12-14T11:30:00Z | CAL-HG35XL5-REFERENCE-2026-BATCH-14 | \[${terms}+\text{calibration}\] \[\text{offset}+${terms}\] | December/reference/trailing-averages/validated | northern-calibration-wing/chamber-42/RACK-208 | reporting/archive/2026-12-14/finalized.csv |`,
        ].join("\n");
        const gateway = await installMockGateway(page, {
          sessionKey: key,
          sessions: [{ key, kind: "direct", label: "Instrument readings", sessionId }],
          historyMessages: [
            chatMessage("user", question, {
              timestamp: 1_800_000_000_000,
              __openclaw: { id: "question", seq: 1 },
            }),
            chatMessage("assistant", content, {
              timestamp: 1_800_000_001_000,
              __openclaw: { id: "answer", seq: 2 },
            }),
          ],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        await waitForControlUiGatewayReady(page);
        const pane = page.locator(".chat-pane-cache__pane--active");
        const prompt = pane.getByText(question, { exact: true });
        const thread = pane.locator(".chat-thread");
        const table = thread.locator(".markdown-table__viewport");
        const search = pane.getByRole("textbox", { name: "Search loaded messages", exact: true });
        await prompt.waitFor();
        const displaySelector = "openclaw-markdown-math[data-display='true']";
        await browserExpect(table.locator(displaySelector).locator(".katex-html")).toHaveCount(2);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await waitForTranscriptScrollIdle(thread);
        const read = () =>
          table.evaluate(
            (viewport, { labels: expectedLabels, displaySelector: selector }) => {
              const bounds = viewport.getBoundingClientRect();
              const left = bounds.left + viewport.clientLeft;
              const right = left + viewport.clientWidth;
              const style = getComputedStyle(viewport);
              const start = left + (Number.parseFloat(style.scrollPaddingLeft) || 0);
              const end = right - (Number.parseFloat(style.scrollPaddingRight) || 0);
              const head = viewport.querySelector("thead")!.getBoundingClientRect();
              const threadBounds = viewport.closest(".chat-thread")!.getBoundingClientRect();
              const displays = viewport.querySelectorAll(selector);
              const cell = displays[0]?.closest("td");
              const ranges = [...(CSS.highlights.get("openclaw-chat-search") ?? [])];
              const parts = Array.from(displays, (clip, i) => {
                const label = expectedLabels[i]!;
                const walker = document.createTreeWalker(
                  clip.querySelector(".katex-html")!,
                  NodeFilter.SHOW_TEXT,
                );
                let node = walker.nextNode();
                while (node) {
                  if (node.textContent?.includes(label)) {
                    break;
                  }
                  node = walker.nextNode();
                }
                if (!node) {
                  throw new Error("Missing rendered label: " + label);
                }
                const index = node.textContent!.indexOf(label);
                const glyphRange = new Range();
                glyphRange.setStart(node, index);
                glyphRange.setEnd(node, index + label.length);
                const glyph = glyphRange.getBoundingClientRect();
                const clipBounds = clip.getBoundingClientRect();
                const clipLeft = clipBounds.left + clip.clientLeft;
                const clipRight = clipLeft + clip.clientWidth;
                return {
                  clipLeft,
                  y: (clipBounds.top + clipBounds.bottom) / 2,
                  offset: clip.scrollLeft,
                  max: clip.scrollWidth - clip.clientWidth,
                  scrollable: getComputedStyle(clip).overflowX === "auto",
                  contentLeft: glyph.left - left + viewport.scrollLeft,
                  neededInnerPan: Math.ceil(glyph.right - clipRight),
                  innerVisible: glyph.left >= clipLeft - 1 && glyph.right <= clipRight + 1,
                  visible:
                    glyph.left >= start &&
                    glyph.right <= end &&
                    glyph.top >= threadBounds.top &&
                    glyph.bottom <= threadBounds.bottom,
                  highlight: ranges
                    .filter(
                      (range): range is Range =>
                        range instanceof Range && clip.contains(range.startContainer),
                    )
                    .map((range) => range.toString())
                    .join(""),
                };
              });
              return {
                left,
                offset: viewport.scrollLeft,
                max: viewport.scrollWidth - viewport.clientWidth,
                header: { x: (left + right) / 2, y: (head.top + head.bottom) / 2 },
                sameCell: Boolean(cell) && displays[1]?.closest("td") === cell,
                parts,
              };
            },
            { labels, displaySelector },
          );
        const readPan = () => table.evaluate((viewport) => viewport.scrollLeft);
        const panTable = async (target: number) => {
          const { header, offset } = await read();
          await page.mouse.move(header.x, header.y);
          await page.mouse.wheel(Math.round(target - offset), 0);
          await expect.poll(readPan).toBe(target);
        };
        const start = await read();
        expect(start.sameCell).toBe(true);
        expect(start.max).toBeGreaterThan(0);
        expect(start.parts.every((part) => part.scrollable && part.max > 180)).toBe(true);
        expect(start.parts.map((part) => part.innerVisible)).toEqual([false, true]);
        const secondLeft = start.parts[1]!.clipLeft - start.left + start.offset;
        await panTable(Math.round(Math.min(start.max, Math.max(0, secondLeft - 60))));
        const intermediate = await read();
        const second = intermediate.parts[1]!;
        await page.mouse.move(Math.max(second.clipLeft, intermediate.left) + 55, second.y);
        await page.mouse.wheel(165, 0);
        await expect.poll(async () => (await read()).parts[1]!.offset).toBeGreaterThan(95);
        const panned = await read();
        expect(panned.offset).toBe(intermediate.offset);
        const first = panned.parts[0]!;
        const chosen = Math.round(
          first.contentLeft - Math.min(first.max, first.neededInnerPan) + 42,
        );
        expect(chosen).toBeLessThanOrEqual(panned.max);
        await panTable(chosen);

        const composer = pane.locator(".agent-chat__composer-combobox textarea");
        const openFind = async () => {
          await composer.press("ControlOrMeta+f");
          await browserExpect(search).toBeFocused();
        };
        await openFind();
        const before = await read();
        expect(before.offset).toBe(chosen);
        expect(before.parts.every((part) => !part.innerVisible && !part.highlight)).toBe(true);
        await captureUiProof(suite, page, "shared-table-math", "before-find.png");
        await search.evaluate((input) => {
          input.addEventListener(
            "input",
            (event) => {
              input.setAttribute("data-trusted-input", String(event.isTrusted));
            },
            { once: true },
          );
        });
        await page.keyboard.insertText(query);
        await browserExpect(search).toHaveValue(query);
        await browserExpect(search).toHaveAttribute("data-trusted-input", "true");
        await prompt.waitFor({ state: "detached" });
        await expect
          .poll(async () =>
            (await read()).parts.map(({ innerVisible, visible, highlight }) => ({
              innerVisible,
              visible,
              highlight,
            })),
          )
          .toEqual(labels.map((highlight) => ({ innerVisible: true, visible: true, highlight })));
        const found = await read();
        expect(found.parts[0]!.offset).toBeGreaterThan(before.parts[0]!.offset);
        expect(found.parts[1]!.offset).toBeLessThan(before.parts[1]!.offset);
        expect(found.offset).toBeLessThan(before.offset);
        await captureUiProof(suite, page, "shared-table-math", "after-find.png");

        const escape = async () => {
          await search.press("Escape");
          await search.waitFor({ state: "detached" });
          await prompt.waitFor();
          await waitForTranscriptScrollIdle(thread);
        };
        await escape();
        await expect.poll(readPan).toBe(chosen);
        expect((await read()).parts.every((part) => !part.highlight)).toBe(true);

        await openFind();
        await page.keyboard.insertText(query);
        await expect.poll(readPan).toBeLessThan(chosen);
        const laterPan = (await readPan()) + 60;
        await panTable(laterPan);
        await escape();
        expect(await readPan()).toBe(laterPan);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
      },
    );
  });

  it("keeps the chosen message visible after dismissing search (end of results)", async () => {
    await suite.withPage({ viewport: { width: 1600, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, { historyMessages });
      await page.goto(suite.server.baseUrl + "chat");
      const pane = page.locator(".chat-pane-cache__pane--active");
      const thread = pane.locator(".chat-thread");
      await thread.locator('[data-entry-id="folio-78"]').waitFor();
      await thread.hover();
      await page.mouse.wheel(0, -2300);
      await waitForTranscriptScrollIdle(thread);
      await pane.locator(".agent-chat__composer-combobox textarea").press("ControlOrMeta+f");
      const search = pane.getByRole("textbox", { name: "Search loaded messages" });
      await search.fill("Folio 4");
      await waitForTranscriptScrollIdle(thread);
      await thread.hover();
      await page.mouse.wheel(0, await thread.evaluate((el) => el.scrollHeight));
      await waitForTranscriptScrollIdle(thread);
      expect(await chatThreadDistanceFromBottom(page)).toBeLessThanOrEqual(2);
      const mark = await firstVisibleMessage(thread);
      const selected = thread.locator(`.chat-bubble[data-entry-id="${mark.id}"]`);
      await search.press("Escape");
      await search.waitFor({ state: "hidden" });
      await waitForTranscriptScrollIdle(thread);
      await browserExpect(selected).toBeInViewport();
    });
  });

  it.each([
    "close",
    "escape with a match",
    "close while streaming",
    "clear with Find open",
    "clear after reading results",
    "close from latest",
  ] as const)(
    "restores the last reading position when closing or clearing transcript search (%s)",
    async (action) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        if (action === "clear with Find open") {
          await page.setViewportSize({ width: 390, height: 844 });
        }
        const gateway = await installMockGateway(page, { historyMessages });
        await page.goto(suite.server.baseUrl + "chat");
        const pane = page.locator(".chat-pane-cache__pane--active");
        const thread = pane.locator(".chat-thread");
        await thread.locator('[data-entry-id="folio-78"]').waitFor();
        const composer = pane.locator(".agent-chat__composer-combobox textarea");
        const streaming = action === "close while streaming";
        const liveText = "The field report is still coming in.";
        const runId = streaming
          ? requireString(
              (await sendChat(page, gateway, "Start the report")).idempotencyKey,
              "run id",
            )
          : undefined;
        if (runId) {
          await gateway.emitGatewayEvent("chat", chatDelta(runId, liveText, "main"));
          await thread.locator(".chat-bubble.streaming").getByText(liveText).waitFor();
        }
        await composer.fill("Unsent field notes");
        const following = action === "close from latest";
        if (following) {
          await expect.poll(() => chatThreadDistanceFromBottom(page)).toBeLessThanOrEqual(2);
        } else {
          await thread.hover();
          await page.mouse.wheel(0, -2300);
        }
        await waitForTranscriptScrollIdle(thread);
        let mark = await firstVisibleMessage(thread);

        await composer.press("ControlOrMeta+f");
        const search = pane.getByRole("textbox", { name: "Search loaded messages" });
        if (action === "clear with Find open") {
          await search.waitFor();
          await waitForTranscriptScrollIdle(thread);
          mark = await firstVisibleMessage(thread);
        }
        if (action === "clear after reading results" || following) {
          await search.fill("orchard");
          await waitForTranscriptScrollIdle(thread);
          expect(await thread.evaluate((el) => el.scrollTop)).toBe(0);
        }
        if (action === "clear after reading results") {
          await thread.hover();
          const delta = await thread.evaluate(
            (el) => (el.scrollHeight - el.clientHeight) / 2 - el.scrollTop,
          );
          await page.mouse.wheel(0, delta);
          await waitForTranscriptScrollIdle(thread);
          const result = await firstVisibleMessage(thread);
          expect(result.id).not.toBe(mark.id);
          mark = result;
        }
        const matching = action === "escape with a match";
        await search.fill(matching ? "Folio 3 · orchard" : "absent-from-the-transcript");
        if (matching) {
          await thread.getByText("Folio 3 · orchard", { exact: true }).waitFor();
          await waitForTranscriptScrollIdle(thread);
        } else if (runId) {
          await expect.poll(() => thread.locator('[data-entry-id^="folio-"]').count()).toBe(0);
          const reply = thread.locator(".chat-bubble.streaming");
          await reply.getByText(liveText).waitFor();
          const notice = thread.getByText("No matches in the messages loaded so far.");
          await notice.waitFor();
          const query = await search.inputValue();
          await gateway.emitGatewayEvent("chat", chatDelta(runId, `${liveText} ${query}`, "main"));
          await reply.getByText(query).waitFor();
          await notice.waitFor({ state: "hidden" });
        } else {
          await thread.getByText("No matches in the messages loaded so far.").waitFor();
        }
        if (action === "clear with Find open" || action === "clear after reading results") {
          await search.fill("");
        } else if (matching) {
          await search.press("Escape");
        } else {
          await pane.getByRole("button", { name: "Close search" }).click();
        }
        await thread.locator(".chat-bubble").first().waitFor();
        if (following) {
          await expect.poll(() => chatThreadDistanceFromBottom(page)).toBeLessThanOrEqual(2);
        }
        await waitForTranscriptScrollIdle(thread);
        if (following) {
          expect(await chatThreadDistanceFromBottom(page)).toBeLessThanOrEqual(2);
        } else {
          const restored = thread.locator(`.chat-bubble[data-entry-id="${mark.id}"]`);
          expect(await restored.count()).toBe(1);
          const top = await restored.evaluate((el) => el.getBoundingClientRect().top);
          expect(Math.abs(top - mark.top)).toBeLessThanOrEqual(2);
        }
        expect(await composer.inputValue()).toBe("Unsent field notes");
      });
    },
  );
});
