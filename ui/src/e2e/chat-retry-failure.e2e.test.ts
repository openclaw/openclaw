import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { assert, expect, it } from "vitest";
import {
  controlUiSessionUrl,
  installMockGateway,
  pauseVirtualClock,
} from "../test-helpers/control-ui-e2e.ts";
import { openChatModelPicker } from "../test-helpers/select-picker-e2e.ts";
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
async function openRun(page: Page, installedGateway?: Gateway) {
  const gateway = installedGateway ?? (await installMockGateway(page, { sessionKey }));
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
  it("keeps a parked message queued while the pane can stop a scheduled retry", async () => {
    await suite.withPage({}, async ({ page }) => {
      const now = Date.now();
      const resetAt = now + 120_000;
      await page.clock.install({ time: now });
      const gateway = await installMockGateway(page, { sessionKey });
      await page.goto(suite.server.baseUrl + "settings/appearance");
      await page.locator("[data-settings-follow-up-mode]").selectOption("queue");
      const { runId } = await openRun(page, gateway);
      const composer = page.locator(".agent-chat__input textarea");
      const stop = page.getByRole("button", { name: "Stop", exact: true });
      const parked = "Keep this message queued.";
      const row = page.locator(".chat-queue__item").filter({ hasText: parked });
      const steer = row.getByRole("button", { name: /Steer/i });
      await stop.waitFor();
      await composer.fill(parked);
      await composer.press("Enter");
      await steer.waitFor({ state: "attached" });
      await gateway.setMethodDelay("sessions.abort", "forever");
      await stop.click();
      await page.getByText("Queue paused", { exact: true }).waitFor();
      const failed = {
        key: sessionKey,
        kind: "direct",
        updatedAt: now,
        status: "failed",
        lastRunId: runId,
      };
      await gateway.setSessionsListResponse({ sessions: [failed] });
      await gateway.setHistoryMessages([
        message("user", prompt, now - 1, ["input", 1, runId]),
        message("custom", summary, now, ["failure", 2, runId], {
          customType: "run-failed-before-reply",
          openclawRunError: {
            runId,
            summary,
            cause: { provider: "fixture", failoverReason: "rate_limit", rateLimitResetAt: resetAt },
          },
        }),
      ]);
      await chat(gateway, runId, "error", { errorMessage: summary });
      await gateway.setMethodDelay("sessions.abort", null);
      const offer = page.getByRole("button", { name: /^Try at / });
      await offer.waitFor();
      await gateway.setMethodDelay("sessions.messages.subscribe", "forever");
      await offer.click();
      await page.getByText(/^Trying again at /).waitFor();
      expect.soft(await steer.count(), "Steer on an idle chat").toBe(0);
      await composer.press("Enter");
      await page.clock.runFor(250);
      expect(
        await gateway.getRequests("chat.send", { message: parked }),
        "parked sends after empty Enter",
      ).toHaveLength(0);
      await stop.click();
      await offer.click();
      await composer.press("Escape");
      await gateway.setMethodDelay("sessions.messages.subscribe", null);
      await page.clock.fastForward(121_000);
      await page.clock.runFor(250);
      expect(await gateway.getRequests("chat.send"), "only the original request").toHaveLength(1);
      await row.waitFor();
      await page.getByRole("button", { name: "Try again", exact: true }).waitFor();
    });
  });

  it("preserves restart partials and the ordinary resume input through reload", async () => {
    await suite.withPage({ viewport: { width: 1160, height: 850 } }, async ({ page }) => {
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
      const live = page.locator(".chat-pane-cache__pane--active .chat-transcript-announcement");
      const input = page.locator(".agent-chat__input textarea");
      const initial = await input.boundingBox();
      const announcements = await live.evaluateHandle((region) => {
        const updates: string[] = [];
        const observer = new MutationObserver(() => {
          if (region.textContent) {
            updates.push(region.textContent);
          }
        });
        observer.observe(region, { childList: true, characterData: true, subtree: true });
        return () => updates;
      });
      const label = "Trying fallback model: example/fallback";
      for (let seq = 12; seq < 18; seq++) {
        await gateway.emitGatewayEvent("agent", {
          runId,
          sessionKey,
          stream: "lifecycle",
          seq,
          ts: now + 8_000 + seq,
          data: {
            phase: "fallback",
            selectedProvider: "example",
            selectedModel: "primary",
            activeProvider: "example",
            activeModel: "fallback",
          },
        });
        await page.clock.runFor(64);
        expect(await status.textContent()).toContain(label);
        expect(await announcements.evaluate((read) => read())).toEqual([label]);
        expect(await input.boundingBox()).toEqual(initial);
      }
      await page.clock.runFor(15_000);
      expect(await status.textContent()).toContain(label);
      expect(await input.boundingBox()).toEqual(initial);
      await input.press("ControlOrMeta+f");
      const search = page.getByRole("textbox", { name: "Search loaded messages" });
      await search.waitFor();
      await search.press("Escape");
      await page.clock.runFor(128);
      expect(await search.count()).toBe(0);
      expect(await status.textContent()).toContain(label);
      expect(await announcements.evaluate((read) => read())).toEqual([label]);
      for (const [seq, phase, reason, wait] of [
        [18, "waiting_for_model", "slot", "Waiting for a free model slot"],
        [19, "waiting_for_model", "response", "Waiting for the local model to respond"],
        [20, "starting_model", undefined, "Waiting for a response"],
      ] as const) {
        await gateway.emitGatewayEvent("agent", {
          runId,
          sessionKey,
          stream: "run_status",
          seq,
          ts: now + 23_000 + seq,
          data: { phase, reason },
        });
        await page.clock.runFor(64);
        expect(await status.textContent()).toContain(`${wait}: example/fallback`);
        expect(await announcements.evaluate((read) => read())).toEqual([label]);
      }
      const saved = message(
        "assistant",
        "Trying a fallback model.",
        now + 24_000,
        ["switch-1", 2, runId],
        {
          openclawDeliveryMirror: {
            kind: "model-fallback",
            fromModel: "example/primary",
            toModel: "example/fallback",
            runId,
          },
        },
      );
      const history = [message("user", prompt, now, ["input", 1, runId]), saved];
      await gateway.setHistoryMessages(history);
      await receipt(gateway, runId, saved, "switch-1", 2);
      const divider = page.getByRole("separator", {
        name: "Model fallback: example/primary → example/fallback",
        exact: true,
      });
      await expect
        .poll(async () => {
          await page.clock.runFor(64);
          return divider.count();
        })
        .toBe(1);
      expect(await status.textContent()).toContain("Waiting for a response");
      expect((await status.allTextContents()).join(" ")).not.toContain("example/fallback");
      expect(await announcements.evaluate((read) => read())).toEqual([label]);
      expect(await input.boundingBox()).toEqual(initial);
      expect(await page.locator(".compaction-indicator--fallback").count()).toBe(0);
      await gateway.emitGatewayEvent("agent", {
        runId,
        sessionKey,
        stream: "assistant",
        seq: 21,
        ts: now + 24_001,
        data: { text: "Continuing the review." },
      });
      await page.clock.runFor(32);
      await expect.poll(() => status.count()).toBe(0);
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      const answer = message("assistant", "The review is complete.", now + 24_002, [
        "answer",
        3,
        runId,
      ]);
      await gateway.setHistoryMessages([...history, answer]);
      await chat(gateway, runId, "final", { seq: 22, message: answer });
      await expect
        .poll(async () => {
          await page.clock.runFor(64);
          return paragraph(page, "The review is complete.").isVisible();
        })
        .toBe(true);
      expect(await page.locator(".chat-run-failure, .chat-error").count()).toBe(0);
    });
  });

  it("renders one durable terminal notice, preserves partial output and offers safe recovery", async () => {
    await suite.withPage({ viewport: { width: 1160, height: 850 } }, async ({ page }) => {
      const { gateway, runId } = await openRun(page);
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      const now = Date.now();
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
      const conversation = () =>
        page.evaluate(() => {
          const thread = document.querySelector(".chat-thread")!;
          const line = document.querySelector(".chat-run-failure")!.getBoundingClientRect();
          return { top: line.top, scrollHeight: thread.scrollHeight, scrollTop: thread.scrollTop };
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
          expect(await touchPage.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
          expect(await touchCopy.evaluate((node) => getComputedStyle(node).opacity)).toBe("1");
          expect(await touchCopy.evaluate((node) => node.getBoundingClientRect().width)).toBe(32);
        },
      );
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
    });
  });
});
