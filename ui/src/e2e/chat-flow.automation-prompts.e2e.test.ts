import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { createCronJob } from "../test-helpers/cron.ts";
import {
  agentEvent,
  chatEvent,
  chatFixture,
  persistedText,
  sendChat,
  sessionMessage,
  sessionState,
  timedText,
  transcript,
} from "./chat-flow-fixtures.test-support.ts";
import {
  captureUiProofEnabled,
  createChatFlowE2eSuite,
  requireString,
} from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();
const prompt =
  "[cron:review-watch Continue review] Check the pull request and continue the authorized work. " +
  "Keep the accepted merge request intact. Verify the current head and report only the result.\n\n" +
  "This is an unattended scheduled run. Nobody is present to clarify or approve. " +
  "Your final reply is the deliverable, not a plan or acknowledgment. " +
  "If nothing needs doing, reply with exactly NO_REPLY as the entire final answer.";

suite.define(() => {
  it("shows only saved automations in an active chat without waiting for a final reply", async () => {
    const { page, gateway } = await chatFixture(
      suite,
      { methodResponses: { "cron.run": { ok: true, ran: true } } },
      {
        viewport: { width: 980, height: 720 },
        colorScheme: "light",
      },
    );
    await page.goto(suite.server.baseUrl + "chat");
    const name = "Weekly onboarding readiness digest";
    const send = await sendChat(page, gateway, "Set up a weekly digest for onboarding readiness.");
    const runId = requireString(send.idempotencyKey, "chat send idempotency key");
    const tool = { name: "automations", toolCallId: "declare", parentToolCallId: "code-mode" };
    const plan = {
      type: "automation_creation_plan",
      planId: "digest",
      slots: [{ slotId: "1", name }],
    };
    await gateway.emitGatewayEvent(
      "agent",
      agentEvent(
        runId,
        "main",
        "tool",
        {
          ...tool,
          phase: "start",
          args: { action: "plan", names: [name] },
        },
        1,
        Date.now(),
      ),
    );
    await gateway.emitGatewayEvent(
      "agent",
      agentEvent(
        runId,
        "main",
        "tool",
        {
          ...tool,
          phase: "result",
          isError: false,
          result: { details: plan },
        },
        2,
        Date.now(),
      ),
    );
    const thread = transcript(page);
    const card = thread.getByRole("group", { name: "Automations", exact: true });
    const capture = async (file: string) => {
      if (captureUiProofEnabled) {
        const frame = await takeControlUiScreenshotFrame(page, page.locator("body"), [thread], {
          animations: "disabled",
        });
        await writeFile(path.join(suite.artifactDir, file), frame.png);
      }
    };
    const stop = page.getByRole("button", { name: "Stop" });
    await stop.waitFor();
    await capture("automation-before-save.png");
    expect(await card.count()).toBe(0);
    const published: unknown[] = [];
    const nestedTool = (
      id: string,
      seq: number,
      args: object,
      result: { isError: boolean; details?: object },
    ) => {
      const common = { runId, name: "automations", parentToolCallId: "code-mode" };
      return {
        role: "custom",
        customType: "openclaw.nested-tool.v1",
        display: true,
        timestamp: Date.now(),
        __openclaw: { id, seq, runId },
        content: [
          { ...common, type: "toolCall", id, arguments: args },
          { ...common, type: "toolResult", toolName: "automations", toolCallId: id, ...result },
        ],
      };
    };
    const publishAdd = async (seq: number, isError: boolean, details?: object) => {
      const id = "add-" + seq;
      const message = nestedTool(
        id,
        seq,
        { action: "add", planId: plan.planId, slotId: "1" },
        { isError, details },
      );
      published.push(message);
      await gateway.emitGatewayEvent(
        "session.message",
        sessionMessage(message, id, seq, sessionState([runId], true, "running"), { runId }),
      );
    };
    await publishAdd(3, true);
    expect(await card.count()).toBe(0);
    const job = createCronJob("saved-digest", name, {
      enabled: true,
      schedule: { kind: "cron", expr: "0 9 * * 1", tz: "America/Chicago" },
    });
    await gateway.deferNext("cron.get");
    await publishAdd(4, false, {
      automationCreation: {
        type: "automation_creation_result",
        planId: plan.planId,
        slotId: "1",
        status: "created",
        jobId: job.id,
      },
    });
    await card.getByText("Created", { exact: true }).waitFor();
    const { params } = await gateway.waitForRequest("cron.get");
    expect(params).toEqual({ id: job.id });
    const actions = card.getByRole("button", { name: "More actions for " + name });
    expect(await actions.count()).toBe(0);
    await gateway.setMethodResponse("cron.get", job);
    await gateway.resolveDeferred("cron.get", job);
    await actions.waitFor();
    expect(await card.getByRole("switch").count()).toBe(0);
    expect(await stop.isVisible()).toBe(true);
    await capture("automation-after-save.png");

    // The finished turn ends with its saved automation, below the final answer.
    const answer = "Done. The digest runs every Monday at 9:00 AM.";
    const final = {
      role: "assistant",
      content: [{ type: "text", text: answer }],
      stopReason: "stop",
      timestamp: Date.now(),
      __openclaw: { id: "final", seq: 5, runId },
    };
    // The settled run reloads the Gateway's durable transcript.
    await gateway.setHistoryMessages([
      persistedText("user", "Set up a weekly digest for onboarding readiness.", {
        id: "prompt",
        seq: 0,
        runId,
        idempotencyKey: runId + ":user",
      }),
      nestedTool(
        "declare",
        1,
        { action: "plan", names: [name] },
        { isError: false, details: plan },
      ),
      ...published,
      final,
    ]);
    await gateway.emitGatewayEvent(
      "session.message",
      sessionMessage(final, "final", 5, sessionState([], false, "done"), { runId }),
    );
    await gateway.emitGatewayEvent("chat", chatEvent(runId, "main", "final", { message: final }));
    const reply = thread.getByText(answer, { exact: true });
    await reply.waitFor();
    await expect
      .poll(async () =>
        reply.evaluate(
          (text, target) =>
            Boolean(text.compareDocumentPosition(target!) & Node.DOCUMENT_POSITION_FOLLOWING),
          await card.elementHandle(),
        ),
      )
      .toBe(true);
    await capture("automation-turn-end.png");

    const link = card.getByRole("link", { name: new RegExp(name) });
    const clock = card.locator(".chat-created-automations__clock");
    const [linkBox, cardBox, clockBox] = await Promise.all(
      [link, card, clock].map((target) => target.boundingBox()),
    );
    // The link's overlay covers the whole card, including the clock tile.
    expect(linkBox!.width).toBeLessThan(cardBox!.width);
    expect(
      await card.evaluate((element) => {
        const overlay = getComputedStyle(
          element.querySelector(".chat-created-automations__link")!,
          "::after",
        );
        return overlay.position === "absolute" && overlay.inset === "0px";
      }),
    ).toBe(true);
    await page.mouse.move(clockBox!.x + clockBox!.width / 2, clockBox!.y + clockBox!.height / 2);
    await expect
      .poll(() => link.evaluate((element) => getComputedStyle(element, "::after").backgroundColor))
      .not.toBe("rgba(0, 0, 0, 0)");
    await capture("automation-card-hover.png");

    await actions.click();
    const menu = page.getByRole("menu", { name: "More actions for " + name });
    await menu.getByRole("menuitem", { name: "Pause", exact: true }).waitFor();
    expect(await menu.getByRole("menuitem").allTextContents()).toEqual([
      "Pause",
      "Run now",
      "Open automation",
    ]);
    await capture("automation-card-menu.png");
    await menu.getByRole("menuitem", { name: "Run now", exact: true }).click();
    expect((await gateway.waitForRequest("cron.run")).params).toEqual({
      id: job.id,
      mode: "force",
    });

    await page.mouse.click(clockBox!.x + clockBox!.width / 2, clockBox!.y + clockBox!.height / 2);
    await expect.poll(() => new URL(page.url()).search).toBe("?job=saved-digest&tab=settings");
    expect(new URL(page.url()).pathname).toMatch(/\/automations$/);
  });

  it("collapses recorded automation prompts without hiding results or lookalike user text", async () => {
    const { page } = await chatFixture(
      suite,
      {
        historyMessages: [
          timedText("user", "Please review the change and open a pull request."),
          timedText("assistant", "The fix is ready. I am checking the pull request."),
          timedText("user", prompt, {
            provenance: { kind: "internal_system", sourceTool: "cron" },
          }),
          timedText("assistant", "The pull request is ready for review."),
          timedText("user", "Explain this literal text: [cron:example This is not an automation]"),
        ],
      },
      { viewport: { width: 390, height: 844 }, colorScheme: "light" },
    );
    await page.goto(suite.server.baseUrl + "chat");
    const thread = transcript(page);
    await thread.getByText("The pull request is ready for review.", { exact: true }).waitFor();
    if (captureUiProofEnabled) {
      const frame = await takeControlUiScreenshotFrame(page, page.locator("body"), [thread], {
        animations: "disabled",
      });
      await writeFile(path.join(suite.artifactDir, "automation-prompt.png"), frame.png);
    }
    const disclosure = thread.locator("details", { hasText: "Automation" });
    await expect.poll(() => disclosure.count()).toBe(1);
    expect(await disclosure.getAttribute("open")).toBeNull();
    expect(await thread.getByText(prompt, { exact: true }).isVisible()).toBe(false);
    expect(
      await thread
        .getByText("Explain this literal text: [cron:example This is not an automation]", {
          exact: true,
        })
        .isVisible(),
    ).toBe(true);
    await disclosure.locator("summary").click();
    await thread.getByText(prompt, { exact: true }).waitFor();
    await disclosure.locator("summary").click();
    await expect.poll(() => thread.getByText(prompt, { exact: true }).isVisible()).toBe(false);
    await page.reload();
    await thread.getByText("The pull request is ready for review.", { exact: true }).waitFor();
    expect(await disclosure.getAttribute("open")).toBeNull();
  });
});
