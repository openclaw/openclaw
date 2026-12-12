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

  it.each([
    { source: "composer", disposition: "retry" },
    { source: "recovery", disposition: "retry" },
    { source: "composer", disposition: "discard" },
  ] as const)(
    "retires the failure at the $source send, before Gateway acceptance, then $disposition",
    async ({ source, disposition }) => {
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
        // Failure receipts commit before chat.error; custom reports do not emit session.message.
        await gateway.setHistoryMessages(historyMessages);
        await chat(gateway, runId, "error", { errorMessage: summary });
        const notice = page.locator(".chat-run-failure");
        await notice.waitFor();
        expect(await page.locator(".chat-error").count()).toBe(0);
        expect(await notice.textContent()).not.toContain("⚠");
        await paragraph(page, partial).waitFor();
        const title = notice.getByText("Couldn’t finish this reply", { exact: true });
        await title.waitFor();
        expect(await notice.textContent()).not.toContain(summary.replace("⚠️ ", ""));
        expect(
          await notice.locator("details, [popover], [aria-controls], [tabindex]").count(),
        ).toBe(0);
        const retryButton = notice.getByRole("button", { name: "Try again", exact: true });
        expect(await retryButton.evaluate((node) => node.matches(".btn.primary"))).toBe(true);
        expect(await notice.getByRole("button").count()).toBe(1);
        await page.setViewportSize({ width: 393, height: 852 });
        await expect
          .poll(() => notice.evaluate((node) => node.scrollWidth <= node.clientWidth))
          .toBe(true);
        await page.setViewportSize({ width: 1160, height: 850 });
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
        const retryAction = notice.getByRole("button", { name: "Try again", exact: true });
        const description = notice.locator(".chat-run-failure__description");
        const failureRow = page.locator(".chat-run-failure-row");
        const failureSlot = await notice.evaluate((node) =>
          node.closest(".chat-virtual-row")?.getAttribute("data-virtual-row-key"),
        );
        assert(failureSlot);
        const oldSlot = page.locator(`[data-virtual-row-key=${JSON.stringify(failureSlot)}]`);
        const assertDismissed = async () => {
          await paragraph(page, partial).waitFor();
          await failureRow.waitFor({ state: "detached" });
          expect(await notice.count()).toBe(0);
          await expect
            .poll(() =>
              oldSlot.evaluateAll((rows) =>
                rows.every(
                  (row) =>
                    row.getBoundingClientRect().height === 0 &&
                    row.getAttribute("data-row-size") === "0",
                ),
              ),
            )
            .toBe(true);
          expect(
            await page
              .getByRole("status")
              .filter({ hasText: "Couldn’t finish this reply" })
              .count(),
          ).toBe(0);
        };
        const draftText = "A new request for this chat";
        await draft.fill(draftText);
        await retryAction.waitFor();
        await description
          .getByText("An unexpected error stopped the reply before it was complete.")
          .waitFor();
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.emitGatewayEvent("chat", {
          sessionKey: "agent:main:other-conversation",
          runId: "other-run",
          state: "status",
          phase: "waiting_for_model",
          seq: 1,
        });
        await retryAction.waitFor();
        await gateway.deferNext("chat.send");
        if (source === "recovery") {
          await retryAction.focus();
          await retryAction.press("Enter");
        } else {
          await page.getByRole("button", { name: "Send message" }).click();
        }
        const sent = await gateway.waitForRequest("chat.send");
        const nextText =
          source === "composer"
            ? draftText
            : "Continue from where you stopped. Check which actions already completed before retrying anything.";
        expect(sent.params).toMatchObject({ message: nextText });
        if (source === "recovery") {
          expect(await draft.inputValue()).toBe(draftText);
          await expect
            .poll(() => draft.evaluate((node) => node === document.activeElement))
            .toBe(true);
        }
        await paragraph(page, nextText).waitFor();
        await assertDismissed();
        await gateway.resolveDeferred("chat.send", {
          __mockError: { code: "INVALID_REQUEST", message: "Synthetic next send was rejected" },
        });
        const rejected = page.locator('.chat-send-status[data-send-state="failed"]');
        await rejected.getByText("Not sent", { exact: true }).waitFor();
        await assertDismissed();
        await page.reload();
        await rejected.getByText("Not sent", { exact: true }).waitFor();
        await assertDismissed();
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        if (disposition === "discard") {
          await rejected.getByRole("button", { name: "Discard", exact: true }).click();
          await rejected.waitFor({ state: "hidden" });
          await assertDismissed();
          await page.reload();
          await assertDismissed();
          expect(await paragraph(page, nextText).count()).toBe(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          return;
        }
        await gateway.deferNext("chat.send");
        await rejected.getByRole("button", { name: "Retry queued message", exact: true }).click();
        const retry = await gateway.waitForRequest("chat.send");
        expect(retry.params).toMatchObject({ message: nextText });
        assert(isRecord(retry.params) && typeof retry.params.idempotencyKey === "string");
        const nextRunId = retry.params.idempotencyKey;
        await gateway.resolveDeferred("chat.send", { runId: nextRunId, status: "started" });
        await assertDismissed();
        expect(await paragraph(page, "The next answer is complete.").count()).toBe(0);
        const settled = {
          key: sessionKey,
          kind: "direct",
          updatedAt: now + 1,
          endedAt: now + 1,
          status: "done",
          hasActiveRun: false,
          activeRunIds: [],
          lastRunId: nextRunId,
        };
        await gateway.setSessionsListResponse({ sessions: [settled] });
        await gateway.setMethodResponse("chat.history", {
          messages: [
            ...historyMessages,
            message("user", nextText, now + 1, ["new-input", 4, nextRunId]),
            message("assistant", "The next answer is complete.", now + 2, [
              "new-reply",
              5,
              nextRunId,
            ]),
          ],
          sessionInfo: settled,
        });
        await page.reload();
        await paragraph(page, "The next answer is complete.").waitFor();
        await assertDismissed();
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      });
    },
  );
});
