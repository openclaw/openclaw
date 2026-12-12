import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  captureUiProofEnabled,
  createChatFlowE2eSuite,
  installMockGateway,
  newChatPage,
  textContent,
  waitForChatScrollIdle,
} from "./chat-flow.test-support.ts";
import { historyMessageCount } from "./chat-history-pagination-probe.test-support.ts";

const suite = createChatFlowE2eSuite();

suite.define(() => {
  it.each([false, true])("keeps opened activity after Show earlier (merge=%s)", async (merge) => {
    const page = await newChatPage(suite, {
      viewport: { width: 1440, height: 900 },
      locale: "en-US",
      colorScheme: "light",
      serviceWorkers: "block",
    });
    const activity = (seq: number) => ({
      __openclaw: { id: `activity-${seq}`, seq, runId: `wake-${seq}` },
      role: "toolResult",
      toolCallId: `call-${seq}`,
      toolName: "read",
      content: textContent(`Synthetic file check ${seq} completed.`),
      timestamp: 1_800_000_000_000 + seq,
    });
    const recent = [
      ...Array.from({ length: 19 }, (_, index) => activity(1002 + index)),
      {
        __openclaw: { id: "recent-prompt", seq: 1021 },
        role: "user",
        content: textContent("Please summarize the file checks."),
      },
      {
        __openclaw: { id: "recent-answer", seq: 1022 },
        role: "assistant",
        content: textContent("The file checks are complete. You can inspect the activity above."),
      },
    ];
    const older = Array.from({ length: 1000 }, (_, index) => activity(index + 1));
    const messages = merge
      ? older
      : [
          ...older.slice(0, -1),
          {
            __openclaw: { id: "boundary", seq: 1000 },
            role: "user",
            timestamp: 1_800_000_001_000,
            content: textContent("Start the next file checks."),
          },
        ];
    const gateway = await installMockGateway(page, {
      sessions: [{ key: "agent:main:main", sessionId: "activity-history" }],
      deferredRequests: [{ method: "chat.history", match: { cursor: "older-activity" } }],
      methodResponses: {
        "config.get": { config: { ui: { prefs: { chatShowToolCalls: true } } } },
        "chat.startup": {
          messages: recent,
          hasMore: true,
          nextOffset: recent.length,
          olderCursor: "opening-fill",
          totalMessages: 1022,
          sessionId: "activity-history",
          verboseLevel: "off",
        },
        "chat.history": {
          cases: [
            {
              match: { cursor: "opening-fill" },
              response: {
                messages: [activity(1001)],
                hasMore: true,
                olderCursor: "older-activity",
                totalMessages: 1022,
                sessionId: "activity-history",
              },
            },
            {
              match: { cursor: "older-activity" },
              response: {
                messages,
                hasMore: false,
                totalMessages: 1022,
                sessionId: "activity-history",
              },
            },
          ],
        },
      },
    });
    await page.goto(`${suite.server.baseUrl}chat`);
    const pane = page.locator(".chat-pane-cache__pane--active");
    await expect.poll(() => historyMessageCount(pane)).toBe(22);
    const summaries = pane.locator(".chat-activity-group__summary");
    await summaries.waitFor();
    expect(await summaries.getAttribute("aria-expanded")).toBe("false");
    await summaries.click();
    await expect.poll(() => summaries.getAttribute("aria-expanded")).toBe("true");
    await pane.getByRole("button", { name: "Show earlier", exact: true }).click();
    await gateway.waitForRequest("chat.history", { match: { cursor: "older-activity" } });
    await gateway.resolveDeferred("chat.history");
    await expect.poll(() => historyMessageCount(pane)).toBe(1022);
    await waitForChatScrollIdle(page);
    const retained = summaries.last();
    const expanded = await retained.getAttribute("aria-expanded");
    const retainedBodyId = await retained.getAttribute("aria-controls");
    if (captureUiProofEnabled) {
      const scenario = merge ? "merged" : "separate-control";
      const frame = await takeControlUiScreenshotFrame(page, pane, [retained], {
        animations: "disabled",
        scrollTo: retained,
        elements: [retained],
      });
      await writeFile(path.join(suite.artifactDir, `${scenario}.png`), frame.png);
      await writeFile(
        path.join(suite.artifactDir, `${scenario}.json`),
        JSON.stringify(
          {
            merge,
            expanded,
            historyCount: await historyMessageCount(pane),
            retainedBodyId,
            requests: await gateway.getRequests("chat.history"),
            bounds: frame.elements[0]?.bounds,
          },
          null,
          2,
        ),
      );
    }
    expect(expanded, "the activity opened by the reader stays open").toBe("true");
    if (!merge) {
      const thread = pane.locator(".chat-thread");
      await thread.hover();
      await page.mouse.wheel(0, -100_000);
      await thread.getByText("Start the next file checks.", { exact: true }).waitFor();
      const earlier = pane.locator(
        `.chat-activity-group__summary:not([aria-controls="${retainedBodyId}"])`,
      );
      await expect.poll(() => earlier.getAttribute("aria-expanded")).toBe("false");
    }
  });
});
