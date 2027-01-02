import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { composer, sendMessage } from "./chat-flow-fixtures.test-support.ts";
import {
  newChatPage,
  thinkingLevels,
  chatSessionListResponse,
  createChatFlowE2eSuite,
  expectRequestCountStable,
  controlUiSessionUrl,
  installMockGateway,
  requireRecord,
  waitForRequests,
} from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();
const rosterMatch = { includeGlobal: true };
const sessionKey = "agent:main:session-a";

async function changeReasoning() {
  const page = await newChatPage(suite);
  const roster = chatSessionListResponse();
  const gateway = await installMockGateway(page, {
    methodResponses: {
      "sessions.list": {
        ...roster,
        count: 1,
        sessions: [{ ...roster.sessions[0], fastMode: false, thinkingLevel: "high" }],
        defaults: {
          ...roster.defaults,
          thinkingDefault: "high",
          thinkingLevels: thinkingLevels("off", "low", "medium", "high"),
        },
      },
    },
    sessionKey,
  });

  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));

  const main = page.getByRole("main");
  await main.locator('[data-chat-thinking-select="true"]').click();
  await gateway.deferNext("sessions.patch");
  const thinkingSlider = main.locator('[data-chat-thinking-slider="true"]');
  await expect.poll(() => thinkingSlider.isVisible()).toBe(true);
  await thinkingSlider.press("ArrowLeft");
  const firstPatch = await gateway.waitForRequest("sessions.patch");
  expect(requireRecord(firstPatch.params).thinkingLevel).toBe("medium");
  return { page, gateway, main };
}

suite.define(() => {
  it("edits an unsent message once without replacing a newer draft", async () => {
    const { page, gateway, main } = await changeReasoning();
    await page.keyboard.press("Escape");
    const original = "Send the notes on Thursday";
    const newer = "Draft the follow-up email";
    await sendMessage(page, original);
    const outgoing = main.locator(".chat-group.user", { hasText: original });
    await outgoing.waitFor();
    await composer(page).fill(newer);
    await gateway.rejectDeferred("sessions.patch", {
      code: "INVALID_REQUEST",
      message: "Could not save the reasoning level",
    });
    await outgoing.getByText("Not sent", { exact: true }).waitFor();
    await outgoing.getByRole("button", { name: "Retry queued message" }).waitFor();
    await outgoing.getByRole("button", { name: "Discard", exact: true }).waitFor();
    const edit = outgoing.getByRole("button", { name: "Edit unsent message" });
    const editor = main.getByRole("textbox", { name: "Edit queued message" });
    await edit.click();
    expect(await editor.inputValue()).toBe(original);
    const status = outgoing.locator(".chat-send-status");
    await status.getByText("Not sent", { exact: true }).waitFor();
    expect(await status.getByRole("button").count()).toBe(0);
    await editor.fill("Not this version");
    await main.getByRole("button", { name: "Cancel editing and keep the queued message" }).click();
    await status.getByRole("button", { name: "Retry queued message", exact: true }).waitFor();
    await status.getByRole("button", { name: "Discard", exact: true }).waitFor();
    await edit.click();
    expect(await editor.inputValue()).toBe(original);
    expect(await composer(page).inputValue()).toBe(newer);
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);

    const message = "Send the notes on Friday";
    await editor.fill(message);
    await main
      .locator("[data-chat-queue-item]")
      .getByRole("button", { name: "Send message" })
      .click();
    const request = await gateway.waitForRequest("chat.send");
    expect(request.params).toMatchObject({ message, sessionKey });
    await outgoing.waitFor({ state: "detached" });
    await editor.waitFor({ state: "detached" });
    expect(await composer(page).inputValue()).toBe(newer);
    await expectRequestCountStable(gateway, "chat.send", 1);
  });

  it("keeps send pending until reasoning and speed patches finish", async () => {
    const { page, gateway, main } = await changeReasoning();
    await gateway.deferNext("sessions.patch");
    await main.locator('[data-chat-speed-option="on"]').click();
    await expectRequestCountStable(gateway, "sessions.patch", 1);
    await page.keyboard.press("Escape");

    const prompt = "send with the new reasoning and speed";
    await sendMessage(page, prompt);
    await page.locator(".chat-group.user").getByText(prompt).waitFor({ timeout: 10_000 });
    expect(await page.locator(".chat-group.user .chat-send-status").count()).toBe(0);
    expect(await page.locator(".chat-queue__item").count()).toBe(0);
    expect(await page.locator(".chat-working-indicator").count()).toBe(0);
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);

    const sessionListCount = (await gateway.getRequests("sessions.list", rosterMatch)).length;
    await gateway.resolveDeferred("sessions.patch", {});
    const patches = await waitForRequests(gateway, "sessions.patch", 2);
    expect(requireRecord(patches[1]?.params).fastMode).toBe(true);
    await expect
      .poll(async () => (await gateway.getRequests("sessions.list", rosterMatch)).length)
      .toBeGreaterThan(sessionListCount);
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);

    await gateway.resolveDeferred("sessions.patch", {});
    const sendRequest = await gateway.waitForRequest("chat.send");
    expect(sendRequest.params).toMatchObject({ message: prompt, sessionKey });
  });

  it("dispatches once its settings are confirmed while the roster refresh is still pending", async () => {
    const page = await newChatPage(suite);
    const gateway = await installMockGateway(page, {
      sessionKey,
      models: [{ id: "gpt-5.6-luna", name: "GPT-5.6 Luna", provider: "openai" }],
    });
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
    const main = page.getByRole("main");
    await main.locator('[data-chat-thinking-select="true"]').click();
    const listsBefore = (await gateway.getRequests("sessions.list", rosterMatch)).length;
    await gateway.deferNext("sessions.list", rosterMatch);
    await gateway.deferNext("sessions.list", rosterMatch);
    await main.locator('[data-chat-speed-option="on"]').click();
    await gateway.waitForRequest("sessions.patch");
    await waitForRequests(gateway, "sessions.list", listsBefore + 1, rosterMatch);
    await page.keyboard.press("Escape");
    await sendMessage(page, "send after my settings");
    const request = await gateway.waitForRequest("chat.send");
    expect(await gateway.getRequests("sessions.list", rosterMatch)).toHaveLength(listsBefore + 1);
    await evaluateControlUiContext(page, (application) => {
      void application.sessions.refresh({ force: true, backgroundHydrate: true });
    });
    await gateway.resolveDeferred("sessions.list");
    await waitForRequests(gateway, "sessions.list", listsBefore + 2, rosterMatch);
    expect(requireRecord(request.params).message).toBe("send after my settings");
    await gateway.emitChatFinal({
      runId: String(requireRecord(request.params).idempotencyKey),
      text: "Settings applied and message delivered.",
    });
    await page
      .locator(".chat-bubble")
      .getByText("Settings applied and message delivered.")
      .waitFor();
    await gateway.resolveDeferred("sessions.list");
  });
});
