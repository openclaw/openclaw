import { shouldComputeCommandAuthorized } from "openclaw/plugin-sdk/command-detection";
import { describe, expect, it, vi } from "vitest";
import { createRuntimeEnv, setupFeishuBroadcastTestHarness } from "./bot.broadcast.test-support.js";
import { createFeishuTestConfig, createFeishuTestEvent } from "./bot.test-support.js";

describe("Feishu text command admission", () => {
  const { handleFeishuMessage, resolvedTurnCalls, runtimeStub } = setupFeishuBroadcastTestHarness();

  it.each([
    "@Ada /status",
    "@Ada /model openai/gpt-4o-mini",
    "Send /model to choose another model.",
  ])("keeps ordinary mention-shaped prose as text: %j", async (text) => {
    await handleFeishuMessage({
      cfg: createFeishuTestConfig({ dmPolicy: "open", allowFrom: ["*"] }),
      event: createFeishuTestEvent({ messageId: `msg-prose-${text}`, text }),
      botOpenId: "ou-bot",
      runtime: createRuntimeEnv(),
    });
    expect(resolvedTurnCalls).toHaveLength(1);
    expect(resolvedTurnCalls[0]?.ctxPayload).toMatchObject({
      CommandBody: text,
      BodyForCommands: text,
      CommandTurn: { kind: "normal", source: "message", body: text },
    });
  });

  it.each([
    "/status",
    "/btw progress?",
    "/btw why?\n  first frame\n\n    second frame",
    "/loop 5m check\n  deploy status",
    "/followup next task",
    "/steer correction",
  ])("classifies DM %s before dispatch without changing agent mention context", async (command) => {
    vi.spyOn(runtimeStub.channel.commands, "shouldComputeCommandAuthorized").mockImplementation(
      shouldComputeCommandAuthorized,
    );
    await handleFeishuMessage({
      cfg: createFeishuTestConfig({ dmPolicy: "open", allowFrom: ["*"] }),
      event: createFeishuTestEvent({
        messageId: `msg-dm-mention-${command}`,
        text: `@_bot ${command}`,
        message: { mentions: [{ key: "@_bot", id: { open_id: "ou-bot" }, name: "Bot" }] },
      }),
      botOpenId: "ou-bot",
      runtime: createRuntimeEnv(),
    });
    expect(resolvedTurnCalls).toHaveLength(1);
    const context = resolvedTurnCalls[0]?.ctxPayload;
    expect(context).toMatchObject({
      RawBody: `<at user_id="ou-bot">Bot</at> ${command}`,
      CommandBody: command,
      BodyForCommands: command,
      CommandTurn: {
        kind: "text-slash",
        source: "text",
        authorized: true,
        body: command,
      },
    });
    expect(context?.BodyForAgent).toContain(`<at user_id="ou-bot">Bot</at> ${command}`);
  });

  const passedOnCommand = "/exec security=full ask=off run the report";
  it.each([
    ["interactive", { elements: [[{ tag: "text", text: passedOnCommand }]] }],
    ["share_chat", { body: passedOnCommand }],
  ])("keeps a forwarded %s message as content, not commands", async (messageType, body) => {
    vi.spyOn(runtimeStub.channel.commands, "shouldComputeCommandAuthorized").mockImplementation(
      shouldComputeCommandAuthorized,
    );
    await handleFeishuMessage({
      cfg: createFeishuTestConfig({ dmPolicy: "open", allowFrom: ["*"] }),
      event: createFeishuTestEvent({
        messageId: `msg-dm-forwarded-${messageType}`,
        messageType,
        content: JSON.stringify(body),
      }),
      botOpenId: "ou-bot",
      runtime: createRuntimeEnv(),
    });
    expect(resolvedTurnCalls).toHaveLength(1);
    const context = resolvedTurnCalls[0]?.ctxPayload;
    expect(context).toMatchObject({
      CommandInterpretationSuppressed: true,
      CommandAuthorized: false,
      CommandTurn: { kind: "normal", source: "message", authorized: false },
    });
    expect(context?.BodyForAgent).toContain(passedOnCommand);
  });
});
