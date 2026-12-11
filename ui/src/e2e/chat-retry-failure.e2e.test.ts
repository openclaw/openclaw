import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { assert, expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  installMockGateway,
  pauseVirtualClock,
} from "../test-helpers/control-ui-e2e.ts";
import { openChatModelPicker } from "../test-helpers/select-picker-e2e.ts";
import { captureUiProofEnabled } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI retry and terminal failure" });
const sessionKey = "agent:main:main";
const summary = "⚠️ The AI service needs a short break. Please try again in a few minutes.";
const partial = "I found the relevant code. I’m checking the remaining call sites.";
const resumeText =
  "The Gateway restarted while you were working. Resume your work: check the current state of anything that was in progress (files, processes, subagents, external actions) before repeating it, then continue.";

type Gateway = Awaited<ReturnType<typeof installMockGateway>>;
type Payload = Record<string, unknown>;
const prompt = "Review the remaining call sites and summarize the changes.";
const textContent = (text: string) => [{ type: "text", text }];
function message(
  role: string,
  content: unknown,
  timestamp: number,
  [id, seq, runId]: [string, number, string],
  extra: Payload = {},
) {
  const identity = role === "user" ? { idempotencyKey: runId + ":user" } : { runId };
  return { role, content, timestamp, __openclaw: { id, seq, ...identity }, ...extra };
}
function chat(gateway: Gateway, runId: string, state: string, payload: Payload) {
  return gateway.emitGatewayEvent("chat", { sessionKey, runId, state, ...payload });
}
function paragraph(page: Page, text: string) {
  return page.locator(".chat-thread").getByRole("paragraph").filter({ hasText: text });
}
async function openRun(page: Page) {
  const gateway = await installMockGateway(page, { sessionKey });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  await page.locator(".agent-chat__input textarea").fill(prompt);
  await page.getByRole("button", { name: "Send message" }).click();
  const send = await gateway.waitForRequest("chat.send");
  assert(isRecord(send.params) && typeof send.params.idempotencyKey === "string");
  return { gateway, runId: send.params.idempotencyKey };
}
async function receipt(
  gateway: Gateway,
  runId: string,
  entry: unknown,
  messageId: string,
  messageSeq: number,
) {
  await gateway.emitGatewayEvent("session.message", {
    sessionKey,
    runId,
    clientRunId: runId,
    message: entry,
    messageId,
    messageSeq,
    hasActiveRun: true,
    activeRunIds: [runId],
  });
}

suite.define(() => {
  it("preserves restart partials and the ordinary resume input through reload", async () => {
    await suite.withPage({ viewport: { width: 1160, height: 850 } }, async ({ page }) => {
      // Synthetic Gateway I/O: this proves the UI contract, not an actual Gateway restart.
      const { gateway, runId } = await openRun(page);
      const successorRunId = "restart-recovery-successor";
      const now = Date.now();
      const historyMessages = [
        message("user", prompt, now - 3, ["restart-input", 1, runId]),
        message("assistant", textContent(partial), now - 2, ["restart-partial", 2, runId], {
          stopReason: "aborted",
        }),
        message(
          "user",
          "[System] " + resumeText,
          now - 1,
          ["restart-recovery-input", 3, successorRunId],
          { provenance: { kind: "internal_system", sourceTool: "system-event" } },
        ),
        message("assistant", textContent("The review is complete."), now, [
          "restart-final",
          4,
          successorRunId,
        ]),
      ];
      const thread = page.locator(".chat-thread");
      const partialOutput = thread.getByRole("paragraph").filter({ hasText: partial });
      await chat(gateway, runId, "delta", {
        seq: 1,
        message: { role: "assistant", content: textContent(partial) },
      });
      await partialOutput.waitFor();
      await gateway.setHistoryMessages(historyMessages.slice(0, 2));
      await receipt(gateway, runId, historyMessages[1], "restart-partial", 2);
      await chat(gateway, runId, "aborted", {
        stopReason: "restart",
        seq: 2,
        message: historyMessages[1],
      });
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
      expect(await partialOutput.count()).toBe(1);
      expect(await page.locator(".chat-run-failure, .chat-error").count()).toBe(0);

      // Recovery is admitted by the Gateway's durable system input, never a UI retry/send.
      await gateway.setHistoryMessages(historyMessages.slice(0, 3));
      await receipt(gateway, successorRunId, historyMessages[2], "restart-recovery-input", 3);
      const notice = thread.locator(".chat-notice", { hasText: resumeText });
      await notice.waitFor();
      expect(await notice.locator(".chat-notice__body").count()).toBe(1);
      expect(await notice.getAttribute("role")).toBeNull();
      expect(await notice.locator("button").count()).toBe(0);
      await chat(gateway, successorRunId, "delta", {
        seq: 1,
        message: historyMessages[3],
      });
      await gateway.setHistoryMessages(historyMessages);
      await chat(gateway, successorRunId, "final", {
        seq: 2,
        message: historyMessages[3],
      });
      const answer = thread.getByRole("paragraph").filter({ hasText: "The review is complete." });
      await answer.waitFor();
      expect(await partialOutput.count()).toBe(1);
      expect(await notice.count()).toBe(1);
      expect(await page.locator(".chat-run-failure, .chat-error").count()).toBe(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);

      await gateway.setMethodResponse("chat.history", { messages: historyMessages });
      await page.reload();
      await answer.waitFor();
      await notice.waitFor();
      expect(await partialOutput.count()).toBe(1);
      expect(await notice.locator(".chat-notice__body").count()).toBe(1);
      expect(await page.locator(".chat-run-failure, .chat-error").count()).toBe(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("keeps recovery in the claw row and retires it when the run resumes", async () => {
    await suite.withPage({ viewport: { width: 1160, height: 850 } }, async ({ page }) => {
      await page.clock.install();
      const { gateway, runId } = await openRun(page);
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      await pauseVirtualClock(page);
      const now = await page.evaluate(() => Date.now());
      await gateway.emitGatewayEvent("agent", {
        runId,
        sessionKey,
        stream: "run_status",
        seq: 10,
        ts: now,
        data: {
          phase: "retrying",
          message: "Rate limited. Retrying in 8 seconds (attempt 2/8).",
          retryAt: now + 8_000,
        },
      });
      const status = page.locator(".chat-working-indicator__status");
      // The first live event can load its owner before scheduling the presentation frame.
      await expect
        .poll(async () => {
          await page.clock.runFor(32);
          return status.textContent();
        })
        .toContain("Retrying in 8s");
      expect(await page.locator(".chat-run-failure, .chat-error").count()).toBe(0);
      expect(await status.locator(".chat-working-indicator__elapsed").count()).toBe(1);
      await page.clock.runFor(8_000);
      await expect.poll(() => status.textContent()).toContain("Retrying");
      await gateway.emitGatewayEvent("agent", {
        runId,
        sessionKey,
        stream: "lifecycle",
        seq: 11,
        ts: now + 8_000,
        data: {
          phase: "fallback_step",
          fallbackStepFromModel: "example/primary",
          fallbackStepToModel: "example/fallback",
          fallbackStepFinalOutcome: "next_fallback",
        },
      });
      await page.clock.runFor(32);
      await expect.poll(() => status.textContent()).toContain("Trying fallback model");
      await gateway.emitGatewayEvent("agent", {
        runId,
        sessionKey,
        stream: "assistant",
        seq: 12,
        ts: now + 8_001,
        data: { text: "Continuing the review." },
      });
      await page.clock.runFor(32);
      await expect.poll(() => status.count()).toBe(0);
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      await gateway.emitChatFinal({ runId, text: "The review is complete." });
      await page.clock.runFor(32);
      await paragraph(page, "The review is complete.").waitFor();
      expect(await page.locator(".chat-run-failure, .chat-error").count()).toBe(0);
    });
  });

  it("renders one durable terminal notice, preserves partial output and offers safe recovery", async () => {
    const context = { viewport: { width: 1160, height: 850 }, locale: "en-US", timezoneId: "UTC" };
    await suite.withPage(context, async ({ page }) => {
      const now = Date.UTC(2026, 11, 11, 3, 46);
      await page.clock.setFixedTime(now);
      const { gateway, runId } = await openRun(page);
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      const historyMessages = [
        message("user", prompt, now - 3, ["input", 1, runId]),
        message("assistant", partial, now - 2, ["partial", 2, runId]),
        message("custom", summary, now - 1, ["failure", 3, runId], {
          customType: "run-failed-before-reply",
          openclawRunError: { runId, summary },
        }),
      ];
      await gateway.setHistoryMessages(historyMessages.slice(0, 2));
      await receipt(gateway, runId, historyMessages[1], "partial", 2);
      await paragraph(page, partial).waitFor();
      expect(await page.locator(".chat-run-failure").count()).toBe(0);
      await gateway.setSessionsListResponse({
        sessions: [
          {
            key: sessionKey,
            kind: "direct",
            updatedAt: now,
            endedAt: now,
            status: "failed",
            hasActiveRun: false,
            activeRunIds: [],
            lastRunId: runId,
            lastRunError: summary,
          },
        ],
      });
      // Failure receipts commit before chat.error; custom reports do not emit session.message.
      await gateway.setHistoryMessages(historyMessages);
      await chat(gateway, runId, "error", { errorMessage: summary });
      const notice = page.locator(".chat-run-failure");
      await notice.waitFor();
      expect(await page.locator(".chat-error").count()).toBe(0);
      expect(await notice.textContent()).not.toContain("⚠");
      await paragraph(page, partial).waitFor();
      const toggle = notice.getByRole("button", { name: "Couldn’t finish this reply" });
      const copy = notice.getByRole("button", { name: "Copy error", exact: true });
      const panel = notice.getByRole("dialog", { name: "Couldn’t finish this reply" });
      const retryButton = notice.getByRole("button", { name: "Try again", exact: true });
      expect(await notice.evaluate((el) => getComputedStyle(el).display)).toBe("flex");
      const earlier = notice.getByText("Previous");
      expect(await earlier.count()).toBe(0);
      if (captureUiProofEnabled) {
        const frame = await takeControlUiScreenshotFrame(page, notice, [toggle, retryButton], {
          animations: "disabled",
        });
        await writeFile(join(suite.artifactDir, "current-failure.png"), frame.png);
      }
      const conversation = () =>
        page.evaluate(() => {
          const thread = document.querySelector(".chat-thread")!;
          const line = document.querySelector(".chat-run-failure")!.getBoundingClientRect();
          return {
            top: line.top,
            scrollHeight: thread.scrollHeight,
            scrollTop: thread.scrollTop,
          };
        });
      await page.mouse.move(0, 0);
      expect(await copy.isVisible()).toBe(false);
      const titleBox = await notice.locator(".chat-run-failure__title").boundingBox();
      const retryBox = await retryButton.boundingBox();
      assert(titleBox && retryBox);
      expect(
        Math.abs(titleBox.y + titleBox.height / 2 - retryBox.y - retryBox.height / 2),
      ).toBeLessThan(1);
      expect(retryBox.height).toBe(26);
      const closed = await conversation();
      await toggle.click();
      await panel.waitFor();
      expect(await toggle.getAttribute("aria-expanded")).toBe("true");
      expect(await conversation()).toEqual(closed);
      await expect.poll(() => panel.getAttribute("data-phase")).toBe("open");
      const copyIcon = copy.locator(".chat-copy-btn__icon-copy svg");
      expect(await copyIcon.boundingBox()).toMatchObject({ width: 14, height: 14 });
      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "hidden" });
      expect(await toggle.getAttribute("aria-expanded")).toBe("false");
      expect(await toggle.evaluate((node) => node === document.activeElement)).toBe(true);
      await toggle.click();
      await panel.waitFor();
      await page.mouse.click(5, 5);
      await panel.waitFor({ state: "hidden" });
      expect(await conversation()).toEqual(closed);
      expect(await notice.locator("details").count()).toBe(0);
      expect(await notice.getByRole("button", { name: "Change model", exact: true }).count()).toBe(
        0,
      );
      await page.setViewportSize({ width: 393, height: 852 });
      await expect
        .poll(() => notice.evaluate((node) => node.scrollWidth <= node.clientWidth))
        .toBe(true);
      await page.setViewportSize({ width: 1160, height: 850 });
      await page.emulateMedia({ colorScheme: "dark" });
      await expect.poll(() => page.locator("html").getAttribute("data-theme-mode")).toBe("dark");
      await suite.withPage(
        { viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true },
        async ({ page: touchPage }) => {
          await installMockGateway(touchPage, { sessionKey, historyMessages });
          await touchPage.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
          const touchNotice = touchPage.locator(".chat-run-failure");
          const touchCopy = touchNotice.getByRole("button", { name: "Copy error", exact: true });
          await touchNotice.getByRole("button", { name: "Couldn’t finish this reply" }).tap();
          await touchNotice.locator('[role="dialog"][data-phase="open"]').waitFor();
          expect(await touchNotice.evaluate((el) => getComputedStyle(el).display)).toBe("flex");
          expect(await touchPage.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
          expect(await touchCopy.evaluate((node) => getComputedStyle(node).opacity)).toBe("1");
          expect(await touchCopy.evaluate((node) => node.getBoundingClientRect().width)).toBe(32);
        },
      );
      // Persist the mock Gateway response, not just its current document state.
      await gateway.setMethodResponse("chat.history", { messages: historyMessages });
      await page.reload();
      await notice.waitFor();
      expect(await page.locator(".chat-error").count()).toBe(0);
      await openChatModelPicker(page);
      await expect
        .poll(() => page.locator(".chat-controls__model-picker").getAttribute("open"))
        .not.toBeNull();
      const modelSearch = page.locator("[data-chat-model-search]");
      await expect
        .poll(() => modelSearch.evaluate((node) => node === document.activeElement))
        .toBe(true);
      await page.keyboard.press("Escape");
      const draft = page.locator(".agent-chat__input textarea");
      await draft.fill("Keep this unsent draft");
      await notice.getByRole("button", { name: "Try again", exact: true }).click();
      const retry = await gateway.waitForRequest("chat.send");
      expect(retry.params).toMatchObject({
        message:
          "Continue from where you stopped. Check which actions already completed before retrying anything.",
      });
      expect(await draft.inputValue()).toBe("Keep this unsent draft");
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);

      assert(isRecord(retry.params) && typeof retry.params.idempotencyKey === "string");
      const nextRunId = retry.params.idempotencyKey;
      const answer = "The review is complete.";
      const completedAt = now + 120_000;
      const reply = message("assistant", textContent(answer), completedAt, [
        "retry-final",
        4,
        nextRunId,
      ]);
      const sessionInfo = {
        key: sessionKey,
        kind: "direct",
        updatedAt: completedAt,
        status: "done",
        hasActiveRun: false,
        activeRunIds: [],
        lastRunId: nextRunId,
      };
      await page.clock.setFixedTime(completedAt);
      await gateway.setSessionsListResponse({ sessions: [sessionInfo] });
      await gateway.setMethodResponse("chat.history", {
        messages: [...historyMessages, reply],
        sessionInfo,
      });
      await chat(gateway, nextRunId, "final", { message: reply });
      await gateway.emitGatewayEvent("sessions.changed", { ...sessionInfo, reason: "lifecycle" });
      const completedReply = paragraph(page, answer);
      await completedReply.waitFor();
      await notice.waitFor();
      await retryButton.waitFor({ state: "detached" });
      if (captureUiProofEnabled) {
        await page.mouse.move(0, 0);
        const frame = await takeControlUiScreenshotFrame(page, notice, [toggle, completedReply], {
          animations: "disabled",
          elements: [toggle],
        });
        await writeFile(join(suite.artifactDir, "earlier-failure.png"), frame.png);
        await writeFile(
          join(suite.artifactDir, "earlier-failure-bounds.json"),
          JSON.stringify(frame.elements[0]!.bounds),
        );
      }
      await toggle.click();
      await expect.poll(() => panel.getAttribute("data-phase")).toBe("open");
      expect(await notice.locator(".chat-run-failure__log").textContent()).toBe(
        summary.replace("⚠️ ", ""),
      );
      if (captureUiProofEnabled) {
        const frame = await takeControlUiScreenshotFrame(page, notice, [panel], {
          animations: "disabled",
        });
        await writeFile(join(suite.artifactDir, "earlier-failure-details.png"), frame.png);
      }
      expect(await notice.getByText("3:45 AM").isVisible()).toBe(true);
      expect(await earlier.isVisible()).toBe(true);
      await page.reload();
      await completedReply.waitFor();
      await earlier.waitFor();
      const undated = {
        role: "custom",
        customType: "run-failed-before-reply",
        content: "Earlier billing failure",
        openclawRunError: {
          runId: "old-billing",
          summary: "Earlier billing failure",
          cause: { provider: "openai", failoverReason: "billing" },
        },
      };
      await gateway.setMethodResponse("chat.history", {
        messages: [undated, ...historyMessages, reply],
        sessionInfo,
      });
      await page.clock.setFixedTime(Date.UTC(2026, 11, 12, 3, 46));
      await page.reload();
      await completedReply.waitFor();
      const dated = page.locator(`[data-run-failure="${runId}"]`);
      await dated.getByText(/12\/11.*3:45 AM/).waitFor();
      const billing = page.locator('[data-run-failure="old-billing"]');
      await billing.getByText(/billing problem/i).waitFor();
      expect(await billing.getAttribute("data-ts")).toBeNull();
      expect((await billing.locator(".chat-run-failure__repeat").textContent())?.trim()).toBe(
        "· Previous",
      );
      expect(await billing.getByRole("button", { name: "Open Models" }).count()).toBe(0);
      expect(await retryButton.count()).toBe(0);
      if (captureUiProofEnabled) {
        const frame = await takeControlUiScreenshotFrame(page, billing, [dated], {
          animations: "disabled",
        });
        await writeFile(join(suite.artifactDir, "reloaded-failures.png"), frame.png);
      }
    });
  });
});
