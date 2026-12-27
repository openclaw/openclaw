import { test } from "@e2e-dev/mobile";
import { expect } from "e2e";
import { chatScreen } from "./support/chat.ts";
import { closePairedChat, pairWithGateway, restartPairedChat } from "./support/launch.ts";
import { conversation, submittedMessages } from "./support/messages.ts";

test.describe("Chat after an app restart", () => {
  test.beforeEach(pairWithGateway);

  test("Send a follow-up without pairing again", async ({ app, device, platform, screen }) => {
    const phone = { device, platform, screen };
    const chat = chatScreen(phone);
    const { firstMessage, secondMessage, followUpMessage } = conversation();

    const firstTurn = await chat.sendAndRead(firstMessage);
    const secondTurn = await chat.sendAndRead(secondMessage);

    await restartPairedChat(phone);
    const restoredReplies = await chat.readReplies(secondMessage);
    const draftAfterRestart = await chat.composer.inputValue();
    const pairingPrompts = await chat.pairingPrompt.count();

    const followUpDraft = await chat.draft(followUpMessage);
    const sentBeforeTap = await submittedMessages();
    await chat.send.tap();
    const followUpReplies = await chat.readReplies(followUpMessage);
    const followUpSent = await chat.message(followUpMessage).allTextContents();
    const finalDraft = await chat.composer.inputValue();
    await closePairedChat(app, device);

    expect(firstTurn).toEqual({
      draftBeforeSend: firstMessage.prompt,
      sent: [firstMessage.prompt],
      replies: [firstMessage.reply],
      draftAfterSend: "",
    });
    expect(secondTurn).toEqual({
      draftBeforeSend: secondMessage.prompt,
      sent: [secondMessage.prompt],
      replies: [secondMessage.reply],
      draftAfterSend: "",
    });
    expect(restoredReplies).toEqual([secondMessage.reply]);
    expect(pairingPrompts).toBe(0);
    expect(draftAfterRestart).toBe("");
    expect(followUpDraft).toBe(followUpMessage.prompt);
    expect(sentBeforeTap).toEqual({
      readable: true,
      malformed: 0,
      prompts: [firstMessage.prompt, secondMessage.prompt],
    });
    expect(followUpSent).toEqual([followUpMessage.prompt]);
    expect(followUpReplies).toEqual([followUpMessage.reply]);
    expect(finalDraft).toBe("");
    await expect.poll(submittedMessages).toEqual({
      readable: true,
      malformed: 0,
      prompts: [firstMessage.prompt, secondMessage.prompt, followUpMessage.prompt],
    });
  });
});
