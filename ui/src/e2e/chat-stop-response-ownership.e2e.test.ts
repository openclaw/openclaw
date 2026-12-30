import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { advancePastPointerSendGuard } from "./chat-run-lifecycle.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI Stop response ownership" });

const scenarios = ["current", "replacement", "button", "command"] as const;

async function verifyStopResponse(page: Page, scenario: (typeof scenarios)[number]) {
  const saveWarning = scenario === "button" || scenario === "command";
  const sessionKey = "agent:main:main";
  if (scenario !== "command") {
    await page.clock.install();
  }
  const gateway = await installMockGateway(page, { sessionKey });
  const emitReply = (runId: string, state: "delta" | "aborted", text: string) =>
    gateway.emitGatewayEvent("chat", {
      sessionKey,
      runId,
      state,
      ...(state === "delta" ? { deltaText: text } : {}),
      message: { role: "assistant", content: [{ type: "text", text }] },
    });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  const composer = page.locator(".agent-chat__input textarea");
  const send = page.getByRole("button", { name: "Send message", exact: true });
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  const start = async (prompt: string, reply: string, after = 0) => {
    await composer.fill(prompt);
    await send.click();
    const request = await gateway.waitForRequest("chat.send", { after });
    expect(request.params).toMatchObject({ sessionKey, idempotencyKey: expect.any(String) });
    const id = String(asOptionalRecord(request.params)?.idempotencyKey);
    await emitReply(id, "delta", reply);
    return id;
  };
  const progress = "Original task is working.";
  const runId = await start("Start the original task.", progress);
  await page.locator(".chat-bubble").getByText(progress, { exact: true }).waitFor();
  await gateway.deferNext("sessions.abort");
  if (scenario === "command") {
    await composer.fill("/stop");
    await composer.press("Enter");
  } else {
    await advancePastPointerSendGuard(page);
    await stop.click();
  }
  const abort = await gateway.waitForRequest("sessions.abort");
  expect(abort.params).toEqual({ key: sessionKey, userInitiated: true });

  if (scenario !== "current") {
    await emitReply(runId, "aborted", progress);
    await stop.waitFor({ state: "detached" });
  }
  let visibleReply = progress;
  if (scenario === "replacement") {
    visibleReply = "Replacement task is working.";
    expect(await start("Start the replacement task.", visibleReply, 1)).not.toBe(runId);
  }
  const reply = page.locator(".chat-bubble").getByText(visibleReply, { exact: true });
  await reply.waitFor();
  await composer.fill("Keep this next-message draft.");
  const notice = saveWarning
    ? "Stopped, but a reply could not be saved to history. Copy any visible text before leaving this chat."
    : "The original Stop acknowledgement failed.";
  const search = page.getByRole("textbox", { name: "Search loaded messages" });
  if (scenario === "command") {
    await composer.press("ControlOrMeta+f");
    await search.fill(progress);
  }
  if (saveWarning) {
    await gateway.resolveDeferred("sessions.abort", { status: "aborted", abortedRunId: runId });
    await gateway.emitGatewayEvent("chat", {
      sessionKey,
      runId,
      state: "error",
      errorMessage:
        scenario === "button"
          ? `${notice}\n\nWorker cleanup failed. password=synthetic-stop-secret`
          : notice,
      stopReason: "aborted-partial-persistence-failed",
    });
  } else {
    await gateway.rejectDeferred("sessions.abort", { code: "UNAVAILABLE", message: notice });
  }
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      }),
  );
  if (scenario === "replacement") {
    expect(await page.getByText(notice, { exact: false }).count()).toBe(0);
  } else {
    await page.getByText(notice, { exact: true }).waitFor();
  }
  if (saveWarning) {
    const row = page.locator(".chat-run-failure-row");
    const details = row.locator("details");
    const copy = row.getByRole("button", { name: "Copy error", exact: true });
    expect(
      await row.getByRole("button", { name: "Copy message text", includeHidden: true }).count(),
    ).toBe(0);
    expect(await copy.count()).toBe(0);
    if (scenario === "button") {
      await details.locator("summary").click();
      const safe = notice + "\n\nWorker cleanup failed. password=[redacted]";
      expect(await details.locator("code").textContent()).toBe(safe);
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: new URL(page.url()).origin,
      });
      await copy.click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(safe);
      await details.locator("summary").click();
      expect(await copy.count()).toBe(0);
    } else {
      expect(await details.count()).toBe(0);
      expect(await page.locator(".chat-conversation-notices .chat-run-failure-row").count()).toBe(
        1,
      );
      expect(await page.locator(".chat-thread .chat-run-failure-row").count()).toBe(0);
      expect(await search.evaluate((input) => input === document.activeElement)).toBe(true);
      await row.getByRole("button", { name: "Refresh", exact: true }).waitFor();
      await search.press("Escape");
      expect(
        await row.getByRole("button", { name: "Copy error", includeHidden: true }).count(),
      ).toBe(0);
    }
  }
  expect(await reply.isVisible()).toBe(true);
  expect(await composer.inputValue()).toBe("Keep this next-message draft.");
  await composer.fill("");
  await stop.waitFor({ state: saveWarning ? "detached" : "visible" });
  expect(await gateway.getRequests("sessions.abort")).toEqual([abort]);
  expect(await gateway.getRequests("chat.send")).toHaveLength(scenario === "replacement" ? 2 : 1);
}

suite.define(() => {
  it.each(scenarios)("keeps a delayed Stop response with its original run (%s)", (scenario) =>
    suite.withPage(
      {
        viewport: { width: scenario === "button" ? 390 : 1200, height: 800 },
        isMobile: scenario === "button",
        hasTouch: scenario === "button",
      },
      ({ page }) => verifyStopResponse(page, scenario),
    ),
  );
});
