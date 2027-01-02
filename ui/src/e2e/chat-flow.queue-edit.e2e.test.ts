import { expect, it } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import { captureControlUiE2eFailureDiagnostics } from "../test-helpers/control-ui-e2e.ts";
import {
  confirmIme,
  newChatPage,
  QUEUED,
  queueMessages,
  createChatFlowE2eSuite,
  expectRequestCountStable,
  installMockGateway,
  requireRecord,
  requireString,
  waitForRequests,
} from "./chat-flow.test-support.ts";
import { readOutboxQueue } from "./chat-outbox-payloads.test-support.ts";

const suite = createChatFlowE2eSuite();

async function offlineQueue() {
  const page = await newChatPage(suite);
  const gateway = await installMockGateway(page);
  await page.goto(`${suite.server.baseUrl}chat`);
  const composer = page.locator(".agent-chat__composer-combobox textarea");
  await composer.waitFor({ state: "visible", timeout: 15_000 });
  await page.locator(".agent-chat__empty").waitFor({ state: "visible" });
  await gateway.setOnline(false);
  await gateway.closeLatest();
  await queueMessages(page);
  return { page, gateway, composer };
}

suite.define(() => {
  it("edits a queued message in its row and returns it to its place", async () => {
    const { page, gateway, composer } = await offlineQueue();
    const queueText = () =>
      page.locator(".chat-queue__item").evaluateAll((rows) =>
        rows.map((row) => {
          const editor = row.querySelector(".chat-queue__edit-input");
          return editor instanceof HTMLTextAreaElement
            ? editor.value
            : (row.querySelector(".chat-queue__text")?.textContent ?? "");
        }),
      );
    expect(await queueText()).toEqual([...QUEUED]);
    expect(await page.locator(".chat-queue__grip").count()).toBe(QUEUED.length);

    await composer.fill("a separate composer draft");

    await page.locator(".chat-queue__item").nth(1).dblclick();

    const rowEditor = page.locator(".chat-queue__item").nth(1).locator(".chat-queue__edit-input");
    await rowEditor.waitFor({ timeout: 10_000 });
    await rowEditor.press("ControlOrMeta+A");
    expect(await rowEditor.inputValue()).toBe(QUEUED[1]);
    expect(await composer.inputValue()).toBe("a separate composer draft");
    expect(await queueText()).toEqual([...QUEUED]);
    expect(await page.locator(".chat-queue__item--editing").count()).toBe(1);

    await rowEditor.fill("日本語の編集");
    const confirmationConsumed = await confirmIme(rowEditor, "日本語の編集");

    expect(confirmationConsumed).toBe(false);
    expect(await rowEditor.isVisible()).toBe(true);
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    await rowEditor.dispatchEvent("keyup", { key: "Enter" });
    await rowEditor.press("Enter");

    await expect
      .poll(queueText, { timeout: 10_000 })
      .toEqual([QUEUED[0], "日本語の編集", QUEUED[2]]);
    await expect.poll(() => page.locator(".chat-queue__item--editing").count()).toBe(0);
    expect(await composer.inputValue()).toBe("a separate composer draft");
  });

  it("puts the row back untouched when the edit is cancelled", async () => {
    const { page, composer } = await offlineQueue();

    await composer.fill("a separate composer draft");
    const row = page.locator(".chat-queue__item").nth(1);
    await row.dblclick();
    const rowEditor = row.locator(".chat-queue__edit-input");
    await rowEditor.waitFor({ timeout: 10_000 });
    await rowEditor.fill("a replacement the operator abandons");

    await rowEditor.press("Escape");

    await expect
      .poll(() => page.locator(".chat-queue__item .chat-queue__text").allTextContents(), {
        timeout: 10_000,
      })
      .toEqual([...QUEUED]);
    expect(await composer.inputValue()).toBe("a separate composer draft");
  });

  it("keeps a normal composer send separate from an open row edit", async () => {
    const { page, composer } = await offlineQueue();

    const row = page.locator(".chat-queue__item").nth(1);
    await row.dblclick();
    const rowEditor = row.locator(".chat-queue__edit-input");
    await rowEditor.waitFor({ timeout: 10_000 });
    await composer.fill("a separate composer send");
    await composer.press("Enter");

    await page
      .locator(".chat-queue__item", { hasText: "a separate composer send" })
      .waitFor({ timeout: 10_000 });
    await expect.poll(() => rowEditor.inputValue(), { timeout: 10_000 }).toBe(QUEUED[1]);
    expect(await composer.inputValue()).toBe("");
    expect(await page.locator(".chat-queue__item").count()).toBe(4);

    await rowEditor.press("Escape");
    await expect
      .poll(() => page.locator(".chat-queue__item .chat-queue__text").allTextContents(), {
        timeout: 10_000,
      })
      .toEqual([...QUEUED, "a separate composer send"]);
  });

  async function editWaitingMessage() {
    const page = await newChatPage(suite);
    const gateway = await installMockGateway(page, {
      featureCapabilities: [GATEWAY_SERVER_CAPS.CHAT_SEND_REPLACES_QUEUED],
    });
    await page.goto(`${suite.server.baseUrl}settings/appearance`);
    await page.locator("[data-settings-follow-up-mode]").selectOption("queue");
    await page.goto(`${suite.server.baseUrl}chat?session=main`);
    const composer = page.locator(".agent-chat__composer-combobox textarea");
    await composer.fill("keep the first run active");
    await composer.press("Enter");
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ timeout: 10_000 });
    for (const [index, text] of ["the original", "a later message"].entries()) {
      await composer.fill(text);
      await composer.press("Enter");
      await waitForRequests(gateway, "chat.send", index + 2);
    }
    await expect.poll(async () => (await readOutboxQueue(page)).length).toBe(0);

    await page.locator(".chat-queue__item", { hasText: "the original" }).dblclick();
    const editor = page.locator(".chat-queue__edit-input");
    await editor.fill("the edited text");
    await gateway.deferNext("chat.send");
    await editor.press("Enter");
    const sends = await waitForRequests(gateway, "chat.send", 4);
    const texts = () => page.locator(".chat-queue__item .chat-queue__text").allTextContents();
    await expect.poll(texts).toEqual(["the edited text", "a later message"]);
    return { page, gateway, texts, edit: requireRecord(sends[3]?.params) };
  }

  it("shows an edit in its place and sends it once more after a dropped connection", async () => {
    const { page, gateway, edit } = await editWaitingMessage();
    await gateway.setOnline(false);
    await gateway.closeLatest();
    await page.reload();
    await gateway.setOnline(true);

    const again = requireRecord((await gateway.waitForRequest("chat.send")).params);
    expect(again).toMatchObject({
      message: "the edited text",
      idempotencyKey: edit.idempotencyKey,
      replacesQueued: requireString(edit.replacesQueued, "message the edit replaces"),
    });
    await expectRequestCountStable(gateway, "chat.send", 1);
  });

  it("keeps an edit in its place once the Gateway accepted it", async () => {
    const { page, gateway, texts } = await editWaitingMessage();
    await gateway.resolveDeferred("chat.send");
    await expect.poll(async () => (await readOutboxQueue(page)).length).toBe(0);
    expect(await texts()).toEqual(["the edited text", "a later message"]);
    await expectRequestCountStable(gateway, "chat.send", 4);
  });

  it("offers an edit as a new message when the original already started", async () => {
    const { page, gateway, edit } = await editWaitingMessage();
    await gateway.rejectDeferred("chat.send", {
      message: "The original message already started, so this edit wasn’t sent.",
      details: { reason: "queued-message-gone" },
    });
    const failed = page.locator(".chat-send-status[data-send-state='failed']");
    await failed.getByText("Not sent", { exact: true }).waitFor({ timeout: 15_000 });
    await page.getByText("The original message already started").first().waitFor();
    await failed.getByRole("button", { name: /^Retry/ }).click();
    const sends = await waitForRequests(gateway, "chat.send", 5);
    expect(sends[4]?.params).toMatchObject({ message: "the edited text" });
    expect(sends[4]?.params).not.toHaveProperty("replacesQueued");
    expect(sends[4]?.params).not.toHaveProperty("idempotencyKey", edit.idempotencyKey);
  });

  it("keeps edit, remove, and reorder outcomes exact through reconnect", async () => {
    const page = await newChatPage(suite);
    const gateway = await installMockGateway(page);

    try {
      await page.goto(`${suite.server.baseUrl}settings/appearance`);
      await page.locator("[data-settings-follow-up-mode]").selectOption("queue");
      await page.goto(`${suite.server.baseUrl}chat?session=main`);
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await composer.waitFor({ state: "visible", timeout: 15_000 });
      await composer.fill("keep the first run active");
      await page.getByRole("button", { name: "Send message" }).click();
      const active = requireRecord((await gateway.waitForRequest("chat.send")).params);
      const activeRunId = requireString(active.idempotencyKey, "active run idempotency key");
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ timeout: 10_000 });

      const acceptedSession = {
        key: "agent:main:main",
        sessionId: "session:agent:main:main",
        hasActiveRun: true,
        activeRunIds: [activeRunId],
        status: "running",
      };
      const history = (sessionInfo: typeof acceptedSession) => ({
        sessionId: acceptedSession.sessionId,
        sessionInfo,
        messages: [
          {
            role: "user",
            content: "keep the first run active",
            idempotencyKey: `${activeRunId}:user`,
          },
        ],
      });
      await gateway.setMethodResponse("chat.history", history(acceptedSession));
      await gateway.emitGatewayEvent("sessions.changed", acceptedSession);
      await expect.poll(async () => (await readOutboxQueue(page)).length).toBe(0);

      await gateway.setOnline(false);
      await gateway.closeLatest();
      await page.locator(".agent-chat__input--offline").waitFor({ timeout: 10_000 });
      for (const message of ["send first", "edit before send", "remove me", "send last"]) {
        await composer.fill(message);
        await composer.press("Enter");
        await page.locator(".chat-queue__item", { hasText: message }).waitFor({ timeout: 10_000 });
      }
      const editRow = page.locator(".chat-queue__item", { hasText: "edit before send" });
      await editRow.dblclick();

      const inlineEditor = page.locator(".chat-queue__edit-input");
      await inlineEditor.waitFor({ timeout: 10_000 });
      await inlineEditor.press("ControlOrMeta+A");
      await page.keyboard.insertText("edited before send");
      await inlineEditor.press("Control+Enter");
      await page.locator(".chat-queue__item", { hasText: "edited before send" }).waitFor();
      expect(await page.getByRole("alert").count()).toBe(0);

      const lastGrip = page
        .locator(".chat-queue__item", { hasText: "send last" })
        .locator(".chat-queue__grip");
      await lastGrip.focus();
      for (const expected of [
        ["send first", "edited before send", "send last", "remove me"],
        ["send first", "send last", "edited before send", "remove me"],
        ["send last", "send first", "edited before send", "remove me"],
      ]) {
        await page.keyboard.press("ArrowUp");
        await expect
          .poll(() => page.locator(".chat-queue__item .chat-queue__text").allTextContents())
          .toEqual(expected);
      }

      const row = page.locator(".chat-queue__item", {
        hasText: "remove me",
      });

      const storage = await page.evaluateHandle(() => {
        const descriptor = Object.getOwnPropertyDescriptor(Storage.prototype, "setItem");
        if (!descriptor || typeof descriptor.value !== "function") {
          throw new Error("Storage.setItem is unavailable");
        }
        const original = descriptor.value as (this: Storage, key: string, value: string) => void;
        Object.defineProperty(Storage.prototype, "setItem", {
          ...descriptor,
          value(this: Storage, ...args: [string, string]) {
            if (this === window.sessionStorage) {
              throw new DOMException("exceeded the quota", "QuotaExceededError");
            }
            return Reflect.apply(original, this, args);
          },
        });
        return { restore: () => Object.defineProperty(Storage.prototype, "setItem", descriptor) };
      });
      await row.locator(".chat-queue__remove").click();

      await page
        .getByRole("alert")
        .filter({ hasText: "Couldn’t confirm that your browser removed this message." })
        .getByText("If Remove is still available, try it again.", { exact: true })
        .waitFor({ timeout: 10_000 });
      await row.waitFor();
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);

      await storage.evaluate((owner) => {
        owner.restore();
      });
      await storage.dispose();
      const clicks = await page.evaluateHandle(() => {
        const trace: Array<{ detail: number; rowText?: string }> = [];
        document.addEventListener(
          "click",
          (event) => {
            const target = event.target instanceof Element ? event.target : null;
            trace.push({
              detail: event.detail,
              rowText: target?.closest(".chat-queue__item")?.querySelector(".chat-queue__text")
                ?.textContent,
            });
          },
          { capture: true },
        );
        return trace;
      });
      await row.locator(".chat-queue__remove").click();
      await row.waitFor({ state: "detached", timeout: 10_000 });
      await page
        .locator(".chat-queue__item", { hasText: "edited before send" })
        .locator(".chat-queue__remove")
        .hover();
      await page.mouse.down({ clickCount: 2 });
      await page.mouse.up({ clickCount: 2 });
      expect(await clicks.jsonValue()).toEqual([
        { detail: 1, rowText: "remove me" },
        { detail: 2, rowText: "edited before send" },
      ]);
      await clicks.dispose();
      await page.getByRole("alert").waitFor({ state: "detached", timeout: 10_000 });
      await expect
        .poll(() => page.locator(".chat-queue__item .chat-queue__text").allTextContents())
        .toEqual(["send last", "send first", "edited before send"]);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);

      const queueDisposable = async (text: string) => {
        await composer.fill(text);
        await composer.press("Enter");
        const disposable = page.locator(".chat-queue__item", { hasText: text });
        await disposable.waitFor({ timeout: 10_000 });
        return disposable;
      };
      const singleClickRow = await queueDisposable("single-click removal");
      await singleClickRow.locator(".chat-queue__remove").click();
      await singleClickRow.waitFor({ state: "detached", timeout: 10_000 });
      const keyboardRow = await queueDisposable("keyboard removal");
      await keyboardRow.locator(".chat-queue__remove").focus();
      await page.keyboard.press("Enter");
      await keyboardRow.waitFor({ state: "detached", timeout: 10_000 });
      const removal = await page.evaluateHandle(() => {
        let removed = false;
        const observer = new MutationObserver(() => {
          const queuedRow = [...document.querySelectorAll(".chat-queue__item")].find(
            (item) =>
              item.querySelector(".chat-queue__text")?.textContent === "programmatic removal",
          );
          const button = queuedRow?.querySelector<HTMLButtonElement>(".chat-queue__remove");
          if (button) {
            observer.disconnect();
            button.click();
            removed = true;
          }
        });
        observer.observe(document, { childList: true, subtree: true });
        return { wasRemoved: () => removed };
      });
      await composer.fill("programmatic removal");
      await composer.press("Enter");
      await expect.poll(() => removal.evaluate((proof) => proof.wasRemoved())).toBe(true);
      await removal.dispose();
      const programmaticRow = page.locator(".chat-queue__item", {
        hasText: "programmatic removal",
      });
      await programmaticRow.waitFor({ state: "detached", timeout: 10_000 });
      await expectRequestCountStable(gateway, "chat.send", 1);
      await page.getByRole("alert").waitFor({ state: "detached", timeout: 10_000 });
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);

      const terminalSession = {
        ...acceptedSession,
        activeRunIds: [],
        hasActiveRun: false,
        lastRunId: activeRunId,
        status: "done",
      };
      await gateway.setMethodResponse("chat.history", history(terminalSession));
      await gateway.deferNext("chat.send");
      await gateway.setOnline(true);
      await page
        .locator(".agent-chat__input--offline")
        .waitFor({ state: "detached", timeout: 10_000 });
      await gateway.emitChatFinal({ runId: activeRunId, text: "Initial run completed." });
      await gateway.emitGatewayEvent("sessions.changed", terminalSession);

      const first = requireRecord((await waitForRequests(gateway, "chat.send", 2))[1]?.params);
      expect(first.message).toBe("send last");
      const firstRunId = requireString(first.idempotencyKey, "first queued send idempotency key");
      await gateway.resolveDeferred("chat.send");
      await gateway.emitChatFinal({ runId: firstRunId, text: "First queued turn completed." });

      const second = requireRecord((await waitForRequests(gateway, "chat.send", 3))[2]?.params);
      const secondRunId = requireString(
        second.idempotencyKey,
        "second queued send idempotency key",
      );
      await gateway.emitChatFinal({ runId: secondRunId, text: "Second queued turn completed." });

      const sends = await waitForRequests(gateway, "chat.send", 4);
      const third = requireRecord(sends[3]?.params);
      const thirdRunId = requireString(third.idempotencyKey, "third queued send idempotency key");
      await gateway.emitChatFinal({ runId: thirdRunId, text: "Third queued turn completed." });
      const params = sends.map((request) => requireRecord(request.params));
      expect(params.map((entry) => entry.message)).toEqual([
        "keep the first run active",
        "send last",
        "send first",
        "edited before send",
      ]);
      expect(new Set(params.map((entry) => entry.idempotencyKey)).size).toBe(4);
      await expectRequestCountStable(gateway, "chat.send", 4);
      await page.locator(".chat-queue").waitFor({ state: "detached", timeout: 10_000 });
    } catch (error) {
      await captureControlUiE2eFailureDiagnostics(page, {
        error: error instanceof Error ? error : new Error(String(error)),
        label: "queue-edit-reconnect",
      });
      throw error;
    }
  });
});
