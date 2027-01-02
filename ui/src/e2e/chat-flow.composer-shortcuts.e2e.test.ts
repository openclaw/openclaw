import { expect, it } from "vitest";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import {
  chatFixture,
  configResponse,
  sendChat,
  expectText,
} from "./chat-flow-fixtures.test-support.ts";
import {
  confirmIme,
  chatMessage,
  createChatFlowE2eSuite,
  expectRequestCountStable,
  installMockGateway,
  requireRecord,
  requireString,
  waitForRequests,
} from "./chat-flow.test-support.ts";
import { questionRecord, showQuestion } from "./question-flow.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

const suite = createChatFlowE2eSuite();
const defaultSessionKey = "agent:main:main";

async function openChat(options: Parameters<typeof installMockGateway>[1] = {}, route = "chat") {
  const { page, gateway } = await chatFixture(suite, options);
  await page.goto(`${suite.server.baseUrl}${route}`);
  const pane = page.locator(".chat-pane-cache__pane--active");
  const composer = page.locator(".agent-chat__composer-combobox textarea");
  const button = (name: string) => pane.getByRole("button", { name, exact: true });
  return { page, gateway, pane, composer, button };
}

function quotedChat(role: string, quote: string, id: string) {
  return openChat({
    sessionKey: defaultSessionKey,
    historyMessages: [
      chatMessage(role, quote, {
        timestamp: 1_800_000_000_000,
        __openclaw: { id, seq: 1 },
      }),
    ],
  });
}

suite.define(() => {
  it("persists the chat send shortcut and keeps multiline and IME input safe", async () => {
    const { page, gateway, composer } = await openChat();
    const expectUnsent = async (text: string) => {
      expect(await composer.inputValue()).toBe(text);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    };
    await composer.waitFor({ state: "visible", timeout: 10_000 });

    await composer.fill("日本語");
    expect(await confirmIme(composer, "日本語")).toBe(false);
    await expectUnsent("日本語");
    await composer.dispatchEvent("keyup", { key: "Enter" });

    await composer.evaluate((textarea: HTMLTextAreaElement) => {
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      textarea.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true, data: "中文" }),
      );
      textarea.dispatchEvent(
        new InputEvent("beforeinput", { bubbles: true, inputType: "insertText", data: "中文" }),
      );
      textarea.value = "中文";
      textarea.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "insertText", data: "中文" }),
      );
    });
    await expectUnsent("中文");
    await composer.dispatchEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      isComposing: false,
    });
    await expectUnsent("中文");
    await composer.dispatchEvent("keyup", { key: "Enter" });
    await composer.press("Shift+Enter");
    expect(await composer.inputValue()).toContain("\n");
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);

    await composer.fill("");
    await composer.pressSequentially("default enter send");
    await composer.press("Enter");
    const defaultParams = requireRecord((await gateway.waitForRequest("chat.send")).params);
    expect(defaultParams.message).toBe("default enter send");
    await gateway.emitChatFinal({
      runId: requireString(defaultParams.idempotencyKey, "default send idempotency key"),
      text: "Default shortcut received.",
    });
    await page
      .locator(".chat-thread-inner")
      .getByText("Default shortcut received.")
      .waitFor({ timeout: 10_000 });

    await page.goto(`${suite.server.baseUrl}settings/appearance`);
    const modifierShortcut = page.locator('[data-test-id="send-shortcut-modifier-enter"]');
    await modifierShortcut.click();
    expect(await modifierShortcut.locator("input").isChecked()).toBe(true);

    await page.goto(`${suite.server.baseUrl}chat`);
    await composer.waitFor({ state: "visible", timeout: 10_000 });
    expect(await composer.getAttribute("aria-keyshortcuts")).toBe("Control+Enter Meta+Enter");

    await composer.fill("plain enter stays in the draft");
    await composer.press("Enter");
    expect(await composer.inputValue()).toContain("\n");
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);

    await composer.fill("composition must not send");
    await composer.dispatchEvent("compositionstart");
    await composer.press("Control+Enter");
    await composer.dispatchEvent("compositionend");
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);

    await composer.fill("");
    await composer.pressSequentially("modifier send");
    await composer.press("Meta+Enter");
    const modifierRequest = await gateway.waitForRequest("chat.send");
    expect(requireRecord(modifierRequest.params).message).toBe("modifier send");
  });

  it("restores a quoted draft after reload and keeps cancellation cleared", async () => {
    const sessionKey = defaultSessionKey;
    const quote = "Review all 60 checklist items before sending the summary.";
    const draft = "Please explain the quoted checklist.";
    const { page, gateway, pane, button } = await quotedChat(
      "assistant",
      quote,
      "quoted-checklist",
    );
    const composer = pane.getByRole("textbox", { name: "Chat composer" });
    const group = pane.locator(".chat-group.assistant").filter({ hasText: quote });
    await group.hover();
    await group.getByRole("button", { name: "Reply to message", exact: true }).click();
    const preview = pane.locator(".chat-reply-preview.composer-context-strip");
    await preview.waitFor({ state: "visible" });
    await composer.fill(draft);
    const scopeKey = `chat:v3:${sessionKey}\u0000agent:main`;
    const settledDraft = (text: string | null, reply?: string | null) =>
      waitForCommittedComposerDraft(page, scopeKey, text, 0, undefined, reply);
    await settledDraft(draft);
    await page.reload();
    await expect.poll(() => composer.inputValue()).toBe(draft);
    await group.waitFor({ state: "visible" });

    await expectText(preview.locator(".chat-reply-preview__text"), quote);
    await button("Send message").click();
    const request = await gateway.waitForRequest("chat.send");
    await settledDraft(null, null);
    expect(requireRecord(request.params)).toMatchObject({
      sessionKey,
      message: draft,
      replyToId: "quoted-checklist",
    });
    await gateway.emitChatFinal({
      runId: requireString(requireRecord(request.params).idempotencyKey, "quoted run"),
      text: "The checklist is ready.",
    });
    await pane
      .locator(".chat-group.assistant")
      .getByText("The checklist is ready.", { exact: true })
      .waitFor();
    await button("Stop").waitFor({ state: "detached" });
    const unquotedDraft = "Draft\n01\n02\n03\n04\n05\n06\n07\n08\n09\n10\n11\n12\n13\n14\nEnd";
    await composer.fill(unquotedDraft);
    await settledDraft(unquotedDraft, null);
    await group.hover();
    await group.getByRole("button", { name: "Reply to message", exact: true }).click();
    await preview.waitFor({ state: "visible" });
    await settledDraft(unquotedDraft, "quoted-checklist");
    await composer.focus();
    await composer.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(0, 0));
    await composer.press("ArrowUp");
    await expect.poll(() => composer.inputValue()).toBe(draft);
    await preview.getByRole("button", { name: "Cancel reply", exact: true }).click();
    await preview.waitFor({ state: "hidden" });
    await composer.focus();
    await composer.press("ArrowDown");
    await expect.poll(() => composer.inputValue()).toBe(unquotedDraft);
    await expect
      .poll(() =>
        composer.evaluate(
          ({ scrollTop, scrollHeight, clientHeight }) =>
            scrollTop > 0 && scrollHeight - clientHeight - scrollTop <= 1,
        ),
      )
      .toBe(true);
    await settledDraft(unquotedDraft, null);
    await page.reload();
    await expect.poll(() => composer.inputValue()).toBe(unquotedDraft);
    expect(await preview.count()).toBe(0);
  });

  it("preserves IME reply before deliberate Escape abort", async () => {
    const quote = "Keep this persisted message as the reply source.";
    const { page, gateway, pane, composer, button } = await quotedChat(
      "user",
      quote,
      "ime-reply-source",
    );
    const initialText = "Keep this run active while composing a reply.";
    await composer.fill(initialText);
    await button("Send message").click();
    const sendParams = requireRecord((await gateway.waitForRequest("chat.send")).params);
    const sessionKey = requireString(sendParams.sessionKey, "active session");
    const runId = requireString(sendParams.idempotencyKey, "active run");
    expect(sendParams).toMatchObject({
      message: initialText,
      sessionKey: "agent:main:main",
      idempotencyKey: runId,
    });
    const stop = button("Stop");
    await stop.waitFor({ state: "visible" });
    await expect.poll(() => composer.inputValue()).toBe("");

    await pane.locator('.chat-bubble[data-entry-id="ime-reply-source"]').click({ button: "right" });
    const menu = page.locator(".chat-reply-context-menu");
    await menu.waitFor({ state: "visible" });
    const streamingText = "The active run updates while the reply menu is open.";
    await gateway.emitGatewayEvent("chat", {
      runId,
      sessionKey,
      state: "delta",
      message: chatMessage("assistant", streamingText),
    });
    await pane
      .locator(".chat-bubble.streaming")
      .getByText(streamingText, { exact: true })
      .waitFor();
    await menu.getByRole("menuitem", { name: "Reply to message", exact: true }).click();
    await menu.waitFor({ state: "detached" });
    const preview = pane.locator(".chat-reply-preview");
    const expectQuote = async () =>
      expect(await preview.locator(".chat-reply-preview__text").textContent()).toBe(quote);
    const expectDraft = async (text: string, aborts = 0) => {
      expect(await composer.inputValue()).toBe(text);
      expect(await composer.evaluate((element) => document.activeElement === element)).toBe(true);
      await Promise.all([
        expectRequestCountStable(gateway, "chat.send", 1),
        expectRequestCountStable(gateway, "sessions.abort", aborts),
      ]);
    };
    await preview.waitFor({ state: "visible" });
    await expectQuote();

    expect(await composer.evaluate((element) => document.activeElement === element)).toBe(true);
    await composer.fill("");
    await stop.waitFor({ state: "visible" });
    const primary = pane.locator(".agent-chat__composer-actions .chat-send-btn--send");
    expect(await primary.count()).toBe(0);
    await expectQuote();
    const composingDraft = "Preserve this composing reply draft.";
    await composer.evaluate((element, value) => {
      if (!(element instanceof HTMLTextAreaElement)) {
        throw new Error("Expected composer textarea");
      }
      element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      element.value = value;
      element.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          data: value,
          inputType: "insertCompositionText",
          isComposing: true,
        }),
      );
    }, composingDraft);
    await primary.waitFor({ state: "visible" });
    expect(await primary.isEnabled()).toBe(true);
    await stop.waitFor({ state: "detached" });
    expect(await composer.inputValue()).toBe(composingDraft);
    expect(await composer.evaluate((element) => document.activeElement === element)).toBe(true);
    await page.keyboard.press("Escape");
    await expectQuote();
    await expectDraft(composingDraft);

    await composer.evaluate((element) => {
      element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    await page.keyboard.press("Escape");
    await preview.waitFor({ state: "detached" });
    await expectDraft(composingDraft);

    await page.keyboard.press("Escape");
    const abort = await gateway.waitForRequest("sessions.abort");
    const interrupted = pane.locator(".chat-bubble [role=status]", { hasText: "Interrupted" });
    await interrupted.waitFor({ state: "visible" });
    expect(await interrupted.textContent()).toContain("Interrupted");
    expect(await pane.getByLabel("Run status: Interrupted").count()).toBe(0);
    await expectText(pane.locator(".agent-chat__run-status-announcement"), "Interrupted");
    expect(requireRecord(abort.params)).toEqual({ key: sessionKey, userInitiated: true });
    await stop.waitFor({ state: "detached" });
    await expectDraft(composingDraft, 1);
  });

  it("stops the run with Escape outside the composer after menus take theirs", async () => {
    const { page, gateway, pane, composer, button } = await quotedChat(
      "user",
      "Earlier message.",
      "escape-outside-source",
    );
    await composer.fill("Keep this run active.");
    await button("Send message").click();
    await gateway.waitForRequest("chat.send");
    const stop = button("Stop");
    await stop.waitFor({ state: "visible" });

    await pane
      .locator('.chat-bubble[data-entry-id="escape-outside-source"]')
      .click({ button: "right" });
    const menu = page.locator(".chat-reply-context-menu");
    await menu.waitFor({ state: "visible" });
    await expect
      .poll(() => menu.evaluate((element) => element.contains(document.activeElement)))
      .toBe(true);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await expectRequestCountStable(gateway, "sessions.abort", 0);
    expect(await stop.isVisible()).toBe(true);

    await pane.locator(".chat-thread").focus();
    await page.keyboard.press("Escape");
    const abort = await gateway.waitForRequest("sessions.abort");
    expect(requireRecord(abort.params)).toEqual({
      key: defaultSessionKey,
      userInitiated: true,
    });
    await stop.waitFor({ state: "detached" });
  });

  it("stops the run with Escape when focus is on the page", async () => {
    const { page, gateway, composer, button } = await openChat();
    await composer.fill("Keep this run active.");
    await composer.press("Enter");
    await gateway.waitForRequest("chat.send");
    await button("Stop").waitFor({ state: "visible" });
    await composer.evaluate((element) => element.blur());
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
    await page.keyboard.press("Escape");
    await gateway.waitForRequest("sessions.abort");
    await button("Stop").waitFor({ state: "detached" });
  });

  async function openChatWithDetails(width: number) {
    const steps = [{ step: "Copy the photos", status: "in_progress" }];
    const chat = await openChat({
      featureMethods: [...defaultControlUiFeatureMethods, "progressCard.get"],
      methodResponses: {
        "progressCard.get": {
          card: { sessionKey: defaultSessionKey, revision: 1, updatedAt: Date.now(), steps },
        },
      },
    });
    await chat.page.setViewportSize({ width, height: 900 });
    await chat.composer.fill("Keep this run active.");
    await chat.composer.press("Enter");
    await chat.gateway.waitForRequest("chat.send");
    await chat.button("Stop").waitFor({ state: "visible" });
    return { ...chat, details: await openChatDetails(chat.page) };
  }

  it.each([700, 1280])(
    "lets Escape close Details before it stops the run in a %i pixel window",
    async (width) => {
      const { page, gateway, details } = await openChatWithDetails(width);
      await page.keyboard.press("Escape");
      await details.waitFor({ state: "hidden" });
      await expectRequestCountStable(gateway, "sessions.abort", 0);

      await openChatDetails(page);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await gateway.waitForRequest("sessions.abort");
    },
  );

  it("lets Escape in the message box close floating but not docked Details", async () => {
    const { page, gateway, composer, details } = await openChatWithDetails(1280);
    await composer.focus();
    await page.keyboard.press("Escape");
    await details.waitFor({ state: "hidden" });

    await page.setViewportSize({ width: 1900, height: 900 });
    await openChatDetails(page);
    await page.locator(".chat-details--docked").waitFor();
    await details.focus();
    await page.keyboard.press("Escape");
    await details.waitFor({ state: "hidden" });
    await expectRequestCountStable(gateway, "sessions.abort", 0);

    await openChatDetails(page);
    await composer.focus();
    await page.keyboard.press("Escape");
    await gateway.waitForRequest("sessions.abort");
    expect(await details.isVisible()).toBe(true);
  });

  it.each(["queue", "steer", "collect"] as const)(
    "submits the opposite of %s with modified Enter and sends past an open question",
    async (followUpMode) => {
      const inheritsQueueMode = followUpMode === "collect";
      const runtimeConfig = { messages: { queue: { mode: followUpMode } } };
      const { page, gateway, composer } = await openChat(
        inheritsQueueMode
          ? {
              methodResponses: {
                "config.get": configResponse(runtimeConfig, "composer-shortcut-config"),
              },
            }
          : {},
        "settings/appearance",
      );

      const followUp = page.locator("[data-settings-follow-up-mode]");
      await followUp.waitFor({ state: "visible" });
      if (!inheritsQueueMode) {
        await followUp.selectOption(followUpMode);
      }
      await page.locator('[data-test-id="send-shortcut-enter"]').click();
      await page.goto(`${suite.server.baseUrl}chat`);

      const initialText = "keep the shortcut run active";
      const initialSend = await sendChat(page, gateway, initialText);
      const runId = requireString(initialSend.idempotencyKey, "active run");
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();

      const followUpText = "use the alternate follow-up action";
      await composer.fill(followUpText);
      const primary = page.locator(".agent-chat__composer-actions .chat-send-btn--send");
      await primary.hover();
      const tooltipHost = primary.locator("..");
      const tooltipContent = tooltipHost.locator('[slot="content"]');
      await expect
        .poll(async () => (await tooltipContent.textContent())?.replace(/\s+/gu, ""))
        .toMatch(followUpMode === "steer" ? /^Steer.*Queue/u : /^Queue.*Steer/u);
      await tooltipHost.locator(".tooltip-surface[popover]").waitFor({ state: "visible" });
      expect(await tooltipContent.locator("kbd").count()).toBe(2);
      await composer.press("Control+Enter");

      if (followUpMode === "steer") {
        const queuedRow = page.locator(".chat-queue__item", { hasText: followUpText });
        await queuedRow.waitFor();
        const sends = await waitForRequests(gateway, "chat.send", 2);
        expect(requireRecord(sends[1]?.params)).toMatchObject({
          message: followUpText,
          queueMode: "followup",
          sessionKey: "agent:main:main",
        });
        await gateway.setMethodResponse("chat.history", {
          messages: [chatMessage("user", initialText)],
          sessionId: "session:agent:main:main",
          sessionInfo: {
            key: "main",
            hasActiveRun: false,
            activeRunIds: [],
            lastRunId: runId,
            status: "done",
          },
          thinkingLevel: null,
        });
        await gateway.emitChatFinal({ runId, text: "The original run is done." });
        await queuedRow.waitFor({ state: "detached" });
        await expectRequestCountStable(gateway, "chat.send", 2);
      } else {
        const sends = await waitForRequests(gateway, "chat.send", 2);
        const steerParams = requireRecord(sends[1]?.params);
        expect(steerParams).toMatchObject({
          deliver: false,
          message: followUpText,
          queueMode: "steer",
          sessionKey: "agent:main:main",
        });
        expect(steerParams).not.toHaveProperty("expectedRunId");
        expect(steerParams).not.toHaveProperty("expectedLeafEntryId");

        if (followUpMode === "queue") {
          const requests = [
            {
              ...questionRecord("child-question", { question: "Which child target?" }),
              sessionKey: "agent:main:subagent:child",
              requesterSessionKey: defaultSessionKey,
              runId: "child-run",
            },
            {
              ...questionRecord("app-question", { question: "Which app target?" }),
              sessionKey: defaultSessionKey,
            },
            {
              ...questionRecord("side-question", { question: "Which side target?" }),
              sessionKey: defaultSessionKey,
              runId: "side-run",
            },
          ];
          for (const [index, request] of requests.entries()) {
            const message = `wait behind ${request.id}`;
            await showQuestion(page, gateway, request);
            await composer.fill(message);
            await composer.press("Enter");
            await page.locator(".chat-queue__item", { hasText: message }).waitFor();
            const waiting = await waitForRequests(gateway, "chat.send", index + 3);
            expect(waiting[index + 2]?.params).toMatchObject({ message, queueMode: "followup" });
            await gateway.emitGatewayEvent("question.resolved", {
              id: request.id,
              status: "cancelled",
            });
          }
        }

        const request = {
          ...questionRecord("open-question", { multiSelect: true }),
          sessionKey: defaultSessionKey,
          runId,
        };
        await showQuestion(page, gateway, request);
        const sent = (await gateway.getRequests("chat.send")).length;
        for (const [index, key] of ["Enter", "Control+Enter"].entries()) {
          const message = `past the question with ${key}`;
          await composer.fill(message);
          await composer.press(key);
          const pastSends = await waitForRequests(gateway, "chat.send", sent + index + 1);
          expect(pastSends[sent + index]?.params).toMatchObject({ message, queueMode: "steer" });
        }
      }
    },
  );
});
