import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import {
  CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
} from "../../../src/gateway/control-ui-contract.js";
import { CHAT_TRANSCRIPT_END_THRESHOLD_PX } from "../pages/chat/components/chat-transcript-scroll-events.ts";
import {
  closeChatDetails,
  openChatDetails,
  openChatTaskProgress,
  openDetailsPullRequests,
} from "./chat-details.test-support.ts";
import {
  chatThreadDistanceFromBottom,
  createChatFlowE2eSuite,
  installMockGateway,
  newChatPage,
  scrollChatThreadToTop,
  waitForChatScrollIdle,
  waitForTranscriptScrollIdle,
} from "./chat-flow.test-support.ts";
import { waitForWatchedSessionKey } from "./chat-github-publication.test-support.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";

const suite = createChatFlowE2eSuite();
const dockMethods = [
  "chat.metadata",
  "chat.startup",
  "config.get",
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
];
type DockGeometry = Awaited<ReturnType<typeof dockGeometry>>;

async function dockGeometry(page: Page) {
  return page.locator(".chat-pane-cache__pane--active").evaluate((pane) => {
    const thread = pane.querySelector<HTMLElement>(".chat-thread");
    const inner = pane.querySelector<HTMLElement>(".chat-thread-inner");
    const rows = pane.querySelectorAll<HTMLElement>(".chat-virtual-row");
    const row = rows.item(rows.length - 1);
    const dock = pane.querySelector<HTMLElement>(".chat-footer");
    if (!thread || !inner || !row || !dock) {
      throw new Error("Expected a transcript row and composer dock");
    }
    return {
      distance: Math.round(thread.scrollHeight - thread.scrollTop - thread.clientHeight),
      overhang: Math.round(row.getBoundingClientRect().bottom - dock.getBoundingClientRect().top),
      rowKey: row.getAttribute("data-virtual-row-key"),
      rowHeight: row.offsetHeight,
      tailGap: inner.getBoundingClientRect().bottom - row.getBoundingClientRect().bottom,
      latestVisible:
        pane.querySelector(".chat-scroll-to-bottom")?.getAttribute("data-visible") ?? null,
    };
  });
}

function expectDockClear(report: Record<string, DockGeometry>): void {
  for (const [stage, { distance, overhang }] of Object.entries(report)) {
    expect(distance, `${stage} distance from bottom`).toBeLessThanOrEqual(
      CHAT_TRANSCRIPT_END_THRESHOLD_PX,
    );
    expect(overhang, `${stage} last row overhang into the dock`).toBeLessThanOrEqual(0);
  }
}

type Gateway = Awaited<ReturnType<typeof installMockGateway>>;

function history(prefix: string, length: number, timestamp: number) {
  return Array.from({ length }, (_, index) => ({
    content: [{ text: prefix + " " + index + "\n" + "transcript line\n".repeat(3), type: "text" }],
    role: index % 2 === 0 ? "assistant" : "user",
    timestamp: timestamp + index,
  }));
}

function progressCard(sessionKey: string, markdown: string) {
  return {
    card: {
      sessionKey,
      revision: 1,
      updatedAt: Date.now(),
      markdown,
      steps: [
        { step: "Inspect the workspace", status: "completed" },
        { step: "Verify the findings", status: "in_progress" },
        { step: "Summarize the result", status: "pending" },
      ],
    },
  };
}

async function publishPr(gateway: Gateway, key: string, withChecks = false) {
  await gateway.emitGatewayEvent(CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT, {
    sessions: {
      [key]: {
        pullRequests: [
          {
            number: 144615,
            owner: "openclaw",
            repo: "openclaw",
            branch: "fix/clawhub-publish-metadata-2026-9-4",
            title: "fix: publish ClawHub metadata",
            url: "https://github.com/openclaw/openclaw/pull/144615",
            state: "open",
            additions: 295,
            deletions: 57,
            ...(withChecks
              ? {
                  checks: { state: "failing", passed: 60, failed: 1, skipped: 0, running: 0 },
                  checksUrl: "https://github.com/openclaw/openclaw/pull/144615/checks",
                }
              : {}),
          },
        ],
        rateLimited: false,
        status: "ready",
      },
    },
  });
}

suite.define(() => {
  it("includes native rows in idle readiness without accepting a stable wrong extent", async () => {
    const page = await newChatPage(suite);
    await page.setContent(`<div class="chat-thread" style="height:100px;overflow:auto;width:200px">
      <div class="chat-thread-inner" style="height:200px;position:relative">
        <div class="chat-virtual-row" data-virtual-row-key="retained" style="height:100px"></div>
      </div>
    </div>`);
    const thread = page.locator(".chat-thread");
    const outer = () =>
      thread.evaluate((element) => [element.clientHeight, element.scrollHeight, element.scrollTop]);
    const before = await outer();
    await page.locator(".chat-virtual-row").evaluate((row) => {
      const measure = row.getBoundingClientRect.bind(row);
      row.getBoundingClientRect = () => {
        const rect = measure();
        row.getBoundingClientRect = measure;
        queueMicrotask(() => ((row as HTMLElement).style.height = "140px"));
        return rect;
      };
    });
    const samples: boolean[] = [];
    const evaluate: Locator["evaluate"] = async (fn, arg, options) => {
      const value = await thread.evaluate(fn, arg, options);
      samples.push(Boolean(value));
      return value;
    };
    await waitForTranscriptScrollIdle({ evaluate });
    expect(await outer()).toEqual(before);
    expect(samples[0]).toBe(false);
    expect(samples.at(-1)).toBe(true);
    samples.length = 0;
    await waitForTranscriptScrollIdle({
      evaluate: async (fn, arg, options) => {
        const value = await thread.evaluate(fn, arg, options);
        samples.push(Boolean(value));
        return value;
      },
    });
    expect(samples).toEqual([true]);
    const gap = await thread.evaluate((element) => {
      const inner = element.querySelector(".chat-thread-inner")!;
      const row = element.querySelector(".chat-virtual-row")!;
      return inner.getBoundingClientRect().bottom - row.getBoundingClientRect().bottom;
    });
    // Readiness checks stability; the independent geometry oracle still rejects this extent.
    expect(() => expect(Math.abs(gap)).toBeLessThanOrEqual(1)).toThrow();
  });

  it.each([
    { width: 1280, height: 900 },
    { width: 375, height: 812 },
  ])("keeps replies above the dock ($width x $height)", async ({ width, height }) => {
    const page = await newChatPage(suite, {
      ...createControlUiE2eContextOptions(),
      viewport: { width, height },
    });
    const baseTs = Date.now() - 100_000;
    const historyMessages = history("Dock history", 41, baseTs);
    const gateway = await installMockGateway(page, {
      featureMethods: [...dockMethods, "progressCard.get"],
      historyMessages,
      methodResponses: {
        [SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD]: { subscribed: true },
        "progressCard.get": { card: null },
      },
    });
    const report: Record<string, DockGeometry> = {};
    await page.goto(`${suite.server.baseUrl}chat`);
    await page.getByText("Dock history 40").waitFor({ timeout: 10_000 });
    await expect
      .poll(() => chatThreadDistanceFromBottom(page), { timeout: 10_000 })
      .toBeLessThanOrEqual(CHAT_TRANSCRIPT_END_THRESHOLD_PX);
    await waitForChatScrollIdle(page);
    report.initial = await dockGeometry(page);

    const watchedKey = await waitForWatchedSessionKey(gateway);
    await publishPr(gateway, watchedKey, true);
    const pullRequests = await openDetailsPullRequests(page);
    await pullRequests.getByText("fix: publish ClawHub metadata", { exact: true }).waitFor();
    await waitForChatScrollIdle(page);
    report.afterPr = await dockGeometry(page);
    if (width <= 900) {
      await closeChatDetails(page);
    }

    // A late media/markdown layout can grow the mounted reply in the same
    // task as the final wheel event, before ResizeObserver publishes its size.
    await page.locator(".chat-thread").evaluate((thread) => {
      thread.dispatchEvent(new WheelEvent("wheel", { deltaY: 120 }));
      const reply = thread.querySelector(".chat-virtual-row:last-child .chat-text")!;
      for (let index = 0; index < 6; index++) {
        const paragraph = document.createElement("p");
        paragraph.textContent = `Verification result ${index + 1}: the complete final reply remains readable above the pull request and composer.`;
        reply.append(paragraph);
      }
    });
    await waitForChatScrollIdle(page);
    report.afterLateLayout = await dockGeometry(page);
    expectDockClear({ afterLateLayout: report.afterLateLayout });

    const card = page.locator('[data-progress-card-placement="details"]');
    await gateway.setMethodResponse(
      "progressCard.get",
      progressCard(
        watchedKey,
        "Core npm and Docker publication verified.\n\n- 90 npm plugins + 3 companions verified; core install and Docker digests passed.\n- ClawHub repair CI found a native-Node import regression; owner-boundary fix underway.\n- Repair PR must land before selected-package recovery.\n- 58 ClawHub uploads await owner recovery; selector sync pending.\n- Telegram/Parallels skipped; Vercel mirror advisory failed.",
      ),
    );
    await gateway.emitGatewayEvent("progressCard.changed", {
      revision: 1,
      sessionKey: watchedKey,
    });
    const mobile = width <= 900;
    const openProgress = async () => {
      const progress = await openChatTaskProgress(page);
      if (mobile) {
        await progress.getByText("Verify the findings", { exact: true }).waitFor();
      }
      await waitForChatScrollIdle(page);
    };
    await openProgress();
    report.afterCard = await dockGeometry(page);
    if (!mobile && (await card.getAttribute("open")) === null) {
      await card.locator("summary").click();
      await waitForChatScrollIdle(page);
    }
    await closeChatDetails(page);
    await scrollChatThreadToTop(page);
    if (!mobile) {
      expect(await card.getAttribute("open")).toBe("");
    }
    await openProgress();
    if (!mobile) {
      await card.locator("summary").click();
      await expect.poll(() => card.getAttribute("open")).toBeNull();
    }
    expect(await page.locator(".chat-thread").evaluate((thread) => thread.scrollTop)).toBe(0);
    if (mobile) {
      await closeChatDetails(page);
    }
    const button = page.getByRole("button", { name: "Scroll to latest", exact: true });
    await button.click();
    await waitForChatScrollIdle(page);
    report.afterButton = await dockGeometry(page);
    if (mobile) {
      expect(await page.locator(".chat-mobile-host").isVisible()).toBe(false);
    } else {
      expect(await card.getAttribute("open")).toBeNull();
    }
    await openProgress();
    if (!mobile) {
      await card.locator("summary").click();
      await expect.poll(() => card.getAttribute("open")).toBe("");
      await waitForChatScrollIdle(page);
    }
    report.afterManualOpen = await dockGeometry(page);
    expectDockClear(report);
    if (mobile) {
      // The sheet owns dismissal; Latest must not reopen it after keyboard close.
      await page
        .locator(".chat-mobile-host__header")
        .getByRole("button", { name: "Close", exact: true })
        .press("Escape");
      await page.locator(".chat-mobile-host").waitFor({ state: "hidden" });
      await waitForChatScrollIdle(page);
      await scrollChatThreadToTop(page);
      await button.press("Enter");
      await waitForChatScrollIdle(page);
      expect(await page.locator(".chat-mobile-host").isVisible()).toBe(false);
      return;
    }

    // Interrupt an active Latest return with an explicit keyboard close.
    const thread = page.locator(".chat-thread");
    await thread.press("Home");
    await waitForChatScrollIdle(page);
    await button.press("Enter");
    await openChatDetails(page);
    await card.locator("summary").press("Enter");
    await thread.press("Home");
    await button.press("Enter");
    await waitForChatScrollIdle(page);
    expect(await card.getAttribute("open")).toBeNull();
    await thread.press("Home");
    await openChatDetails(page);
    await card.locator("summary").click();
    await button.press("Enter");
    await waitForChatScrollIdle(page);
    await thread.press("Home");
    expect(await card.getAttribute("open")).toBe("");
  });

  it("keeps a growing run frame above the footer with PRs in Details through committed end-follow", async () => {
    const page = await newChatPage(suite);
    const baseTs = Date.now() - 100_000;
    const historyMessages = history("Stream history", 30, baseTs);
    const runId = "dock-growing-run";
    const runMessage = (id: string, seq: number, fields: Record<string, unknown>) => ({
      timestamp: Date.now(),
      __openclaw: { id, runId, seq },
      ...fields,
    });
    const runHistory: unknown[] = [
      ...historyMessages,
      {
        role: "user",
        content: "Inspect the workspace",
        timestamp: baseTs + 50,
        __openclaw: { id: "dock-user", idempotencyKey: `${runId}:user`, seq: 31 },
      },
      runMessage("dock-commentary", 32, {
        role: "assistant",
        phase: "commentary",
        content:
          "I will inspect the workspace.\n\n" + "Initial commentary paragraph.\n\n".repeat(20),
        timestamp: baseTs + 51,
      }),
      runMessage("dock-seed-tool", 33, {
        role: "toolResult",
        toolCallId: "dock-seed-tool",
        toolName: "exec",
        content: [{ type: "text", text: "Initial check complete" }],
        timestamp: baseTs + 52,
      }),
    ];
    const gateway = await installMockGateway(page, {
      featureMethods: [...dockMethods, "chat.send"],
      historyMessages: runHistory,
      inFlightRun: { runId, text: "" },
      sessionInfo: { activeRunIds: [runId], hasActiveRun: true, key: "agent:main:main" },
      methodResponses: {
        [SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD]: { subscribed: true },
      },
    });
    const report: Record<string, DockGeometry> = {};
    await page.goto(`${suite.server.baseUrl}chat`);
    const thread = page.locator(".chat-pane-cache__pane--active .chat-thread");
    await thread.locator(".chat-virtual-row").last().waitFor();
    // Bring preceding history into the viewport beside the long run.
    const tailHeight = await thread
      .locator(".chat-virtual-row:not([data-prepared-row])")
      .last()
      .evaluate((element) => element.getBoundingClientRect().height);
    await thread.hover();
    await page.mouse.wheel(0, -tailHeight);
    await page.getByText("Stream history 29").waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Scroll to latest", exact: true }).click();
    await waitForChatScrollIdle(page);
    const watchedKey = await waitForWatchedSessionKey(gateway);
    await publishPr(gateway, watchedKey);
    await openDetailsPullRequests(page);
    await page.locator(".chat-pr").first().waitFor();
    await expect
      .poll(() => chatThreadDistanceFromBottom(page), { timeout: 10_000 })
      .toBeLessThanOrEqual(CHAT_TRANSCRIPT_END_THRESHOLD_PX);
    await waitForChatScrollIdle(page);

    const runRow = page.locator('.chat-virtual-row[data-virtual-row-key^="agent-run:"]').last();
    const rowKey = await runRow.getAttribute("data-virtual-row-key");
    const expectGrowth = async (stage: string, before: DockGeometry, text: string) => {
      await expect.poll(() => runRow.locator(".chat-text").last().textContent()).toContain(text);
      await waitForChatScrollIdle(page);
      const after = (report[stage] = await dockGeometry(page));
      expect(after.rowKey).toBe(rowKey);
      expect(after.rowHeight).toBeGreaterThan(before.rowHeight);
      // Preparing earlier rows can refine estimates; compare the committed tail itself.
      expect(Math.abs(after.tailGap)).toBeLessThanOrEqual(1);
      return after;
    };
    let sequence = 0;
    const emitAgent = (stream: string, data: Record<string, unknown>) =>
      gateway.emitGatewayEvent("agent", {
        data,
        runId,
        seq: ++sequence,
        sessionKey: "agent:main:main",
        stream,
        ts: Date.now(),
      });
    for (let step = 1; step <= 4; step += 1) {
      const before = await dockGeometry(page);
      const text =
        `Commentary stage ${step}.\n\n` +
        "Additional findings with enough detail to occupy another paragraph.\n\n".repeat(step * 4);
      await emitAgent("item", {
        kind: "preamble",
        itemId: `dock-progress-${step}`,
        progressText: text,
      });
      const preamble = await expectGrowth(`preamble${step}`, before, `Commentary stage ${step}.`);
      await emitAgent("tool", {
        phase: "start",
        name: "exec",
        toolCallId: `dock-tool-${step}`,
        args: { command: `echo check-${step}` },
      });
      await emitAgent("tool", {
        phase: "result",
        name: "exec",
        toolCallId: `dock-tool-${step}`,
        result: { content: [{ type: "text", text: "Check complete." }] },
      });
      runHistory.push(
        runMessage(`dock-progress-${step}`, 34 + step * 2, {
          role: "assistant",
          content: [{ type: "text", text }],
          openclawStreamFallback: {
            replacementText: text,
            source: "segment",
            itemId: `dock-progress-${step}`,
          },
        }),
        runMessage(`dock-result-${step}`, 35 + step * 2, {
          role: "toolResult",
          toolCallId: `dock-tool-${step}`,
          toolName: "exec",
          content: [{ type: "text", text: "Check complete." }],
        }),
      );
      // The commentary is already visible before the completed tool headline appears.
      await runRow
        .getByRole("button")
        .filter({ hasText: `Ran echo check-${step}` })
        .waitFor();
      const after = await expectGrowth(`commentary${step}`, preamble, `Commentary stage ${step}.`);
      expect(after.latestVisible).toBe("false");
    }
    // Completed items are checkpointed before the terminal clears transient activity.
    const activeSession = { key: "agent:main:main", activeRunIds: [runId], hasActiveRun: true };
    await gateway.setMethodResponse("chat.history", {
      messages: runHistory,
      sessionInfo: activeSession,
      inFlightRun: { runId, text: "" },
    });
    const historyRequests = (await gateway.getRequests("chat.history")).length;
    await gateway.emitGatewayEvent("sessions.changed", {
      phase: "message",
      session: activeSession,
    });
    await gateway.waitForRequest("chat.history", { after: historyRequests });
    await waitForChatScrollIdle(page);
    report.checkpoint = await dockGeometry(page);

    const finalMessage = runMessage("dock-final", 44, {
      role: "assistant",
      phase: "final_answer",
      content: "Workspace checks complete.",
    });
    await gateway.setMethodResponse("chat.history", {
      messages: [...runHistory, finalMessage],
      sessionInfo: { key: "agent:main:main", activeRunIds: [], hasActiveRun: false },
      inFlightRun: null,
    });
    await gateway.emitGatewayEvent("session.message", {
      message: finalMessage,
      messageId: "dock-final",
      messageSeq: 44,
      session: {
        key: "agent:main:main",
        activeRunIds: [],
        hasActiveRun: false,
        status: "done",
        kind: "direct",
        updatedAt: Date.now(),
      },
      runId,
      clientRunId: runId,
      activeRunIds: [],
      hasActiveRun: false,
      sessionKey: "agent:main:main",
    });
    await page.getByText("Workspace checks complete.", { exact: true }).waitFor();
    await waitForChatScrollIdle(page);
    report.final = await dockGeometry(page);
    expectDockClear(report);
  });
});
