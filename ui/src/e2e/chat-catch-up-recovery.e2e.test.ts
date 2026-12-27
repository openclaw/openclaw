import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import {
  chatMessage,
  chatSessionListResponse,
  controlUiSessionUrl,
  createChatFlowE2eSuite,
  installMockGateway,
  newChatPage,
  waitForChatScrollIdle,
} from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();
const visible = ".chat-pane-cache__pane--visible";
const a = "agent:main:session-a";
const b = "agent:main:session-b";
const retryError = { code: "GATEWAY_ERROR", message: "History refresh failed.", retryable: false };

async function capture(page: Page, target: Locator, name: string) {
  const stage = process.env.CHAT_RECOVERY_PROOF_STAGE;
  if (stage !== "before" && stage !== "after") {
    return;
  }
  const frame = await takeControlUiScreenshotFrame(
    page,
    page.locator(`${visible} .chat`),
    [target],
    {
      elements: [target],
      animations: "disabled",
    },
  );
  const annotation = {
    viewport: page.viewportSize()!,
    scale: await page.evaluate(() => window.devicePixelRatio),
    annotations: [
      {
        kind: "outline" as const,
        rect: frame.elements[0]!.bounds,
        text: stage === "before" ? "Recovery cue missing" : "Recovery cue shown",
        labelAt: { x: 32, y: 40 },
        color: "#e6594f",
      },
    ],
  };
  await writeFile(path.join(suite.artifactDir, `${name}-${stage}-clean.png`), frame.png);
  await writeFile(
    path.join(suite.artifactDir, `${name}-${stage}-annotated.png`),
    await rasterizeProofAnnotations(suite.browser, { ...annotation, image: frame.png }),
  );
  console.log(`Recovery proof directory: ${suite.artifactDir}`);
}

suite.define(() => {
  it("explains an empty history failure and offers one retry", async () => {
    const page = await newChatPage(suite);
    const gateway = await installMockGateway(page, {
      subscriptionInitialHistory: false,
      deferredMethods: ["chat.startup"],
      historyMessages: [],
    });
    await page.goto(`${suite.server.baseUrl}chat`);
    await gateway.waitForRequest("chat.startup");
    await gateway.rejectDeferred("chat.startup", retryError);
    const stage = page.locator(`${visible} .chat-history-error__stage`);
    await stage.waitFor({ state: "visible" });
    await capture(page, stage, "empty");
    expect(await stage.textContent()).toContain("History refresh failed.");
    expect(await stage.textContent()).toContain("Try again to load its messages.");
    expect(await stage.getByRole("button", { name: "Retry" }).count()).toBe(1);
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);
  });

  it("retains scroll and an active reply when catch-up fails on return", async () => {
    const page = await newChatPage(suite);
    const runId = "example-run";
    const activeText = "An answer is being prepared.";
    const messages = Array.from({ length: 45 }, (_, index) =>
      chatMessage("assistant", `Conversation message ${index + 1}`, { timestamp: index + 1 }),
    );
    const active = { key: a, activeRunIds: [runId], hasActiveRun: true };
    const inFlightRun = { runId, startedAt: 1_000, text: activeText };
    const gateway = await installMockGateway(page, {
      subscriptionInitialHistory: false,
      sessionKey: a,
      historyMessages: messages,
      inFlightRun,
      sessionInfo: active,
      sessionTranscripts: {
        [a]: { messages, inFlightRun },
        [b]: { messages: [chatMessage("assistant", "Another conversation.")] },
      },
      methodResponses: { "sessions.list": chatSessionListResponse() },
    });
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, a));
    await page.locator(`${visible} .chat-thread`).getByText(activeText).waitFor();
    const thread = page.locator(`${visible} .chat-thread`);
    await waitForChatScrollIdle(page);
    await thread.hover();
    await page.mouse.wheel(0, -900);
    await waitForChatScrollIdle(page);
    const beforeScroll = await thread.evaluate((element) => element.scrollTop);
    expect(beforeScroll).toBeGreaterThan(0);
    await page.locator(`[data-session-key="${b}"] a.sidebar-recent-session__link`).click();
    await page.locator(`${visible} .chat-thread`).getByText("Another conversation.").waitFor();
    const before = (await gateway.getRequests("chat.history", { sessionKey: a })).length;
    await gateway.deferNext("chat.history", { sessionKey: a });
    await page.locator(`[data-session-key="${a}"] a.sidebar-recent-session__link`).click();
    await gateway.waitForRequest("chat.history", { after: before, match: { sessionKey: a } });
    await gateway.rejectDeferred("chat.history", retryError, { match: { sessionKey: a } });
    const error = page.locator(`${visible} .chat-history-error--inline`);
    await error.waitFor({ state: "visible" });
    await waitForChatScrollIdle(page);
    const afterScroll = await page
      .locator(`${visible} .chat-thread`)
      .evaluate((el) => el.scrollTop);
    expect(Math.abs(afterScroll - beforeScroll)).toBeLessThanOrEqual(2);
    expect(await page.locator(`${visible} .chat-thread`).textContent()).toContain(activeText);
    await capture(page, error, "catch-up");
    expect(await error.textContent()).toContain("History refresh failed.");
    expect(await error.textContent()).toContain("Couldn’t load newer messages.");
    expect(await error.getByRole("button", { name: "Retry" }).count()).toBe(1);
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);
  });
});
