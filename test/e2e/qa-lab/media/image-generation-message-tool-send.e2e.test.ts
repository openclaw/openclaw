import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it, vi } from "vitest";
import { useMediaGateway } from "./media-gateway.test-support.js";

const MODEL_REF = "mock-openai/gpt-5.6-luna";
const CONVERSATION = { id: "image-message-tool-send", kind: "group" as const };
const CAPTION = "QA-MESSAGE-TOOL-IMAGE-CAPTION";

function configure(config: OpenClawConfig): OpenClawConfig {
  const openAiProvider = config.models?.providers?.openai;
  if (!openAiProvider) {
    throw new Error("openai image provider is missing from QA gateway config");
  }
  (openAiProvider.request ??= {}).allowPrivateNetwork = true;
  (((config.agents ??= {}).defaults ??= {}).mediaModels ??= {}).image = {
    primary: "openai/gpt-image-1",
  };
  const messages = (config.messages ??= {});
  messages.visibleReplies = "message_tool";
  messages.groupChat = { ...messages.groupChat, visibleReplies: "message_tool" };
  return config;
}

describe("image generation after a message-tool send", () => {
  const fixture = useMediaGateway();

  it("delivers an image the agent already sent exactly once, without an error notice", async () => {
    const { state, transport, gateway } = await fixture.start({
      primaryModel: MODEL_REF,
      alternateModel: MODEL_REF,
      mutateConfig: configure,
    });
    const mediaDir = path.join(
      String(gateway.runtimeEnv.OPENCLAW_STATE_DIR),
      "media",
      "tool-image-generation",
    );
    const logMark = gateway.markLogs();
    await transport.sendInbound({
      accountId: "default",
      conversation: CONVERSATION,
      senderId: "qa-image-operator",
      senderName: "QA Image Operator",
      text: `@openclaw image message tool send qa check. media dir: \`${mediaDir}\``,
    });
    const outbound = () =>
      state
        .getSnapshot()
        .messages.filter(
          (message) =>
            message.direction === "outbound" && message.conversation.id === CONVERSATION.id,
        );
    const media = () => outbound().filter((message) => (message.attachments?.length ?? 0) > 0);
    const summary = () =>
      JSON.stringify(
        outbound().map((message) => ({
          text: message.text,
          isError: message.isError ?? false,
          attachments: message.attachments?.length ?? 0,
        })),
      );
    await vi.waitFor(() => expect(media().length, summary()).toBeGreaterThanOrEqual(1), {
      timeout: 90_000,
      interval: 100,
    });
    const listed = (await gateway.call("sessions.list", { agentId: "qa", limit: 20 })) as {
      sessions?: Array<{ key?: string }>;
    };
    const sessionKey = listed.sessions?.find((session) =>
      session.key?.includes(CONVERSATION.id),
    )?.key;
    expect(sessionKey, JSON.stringify(listed)).toEqual(expect.any(String));
    // Activity clears only after the completion wake and any fallback delivery settle.
    await vi.waitFor(
      async () =>
        expect(
          JSON.stringify(
            await gateway.call("tools.invoke", {
              name: "image_generate",
              args: { action: "status" },
              sessionKey,
            }),
          ),
        ).toContain("No active image generation task is currently running"),
      { timeout: 120_000, interval: 500 },
    );
    const logs = gateway.readLogsSince(logMark);
    expect(media(), `${summary()}\n${logs.slice(-4000)}`).toHaveLength(1);
    expect(media()[0]?.text ?? "", summary()).toContain(CAPTION);
    expect(
      outbound().filter((message) => message.isError === true || /⚠️/u.test(message.text ?? "")),
      summary(),
    ).toHaveLength(0);
  }, 240_000);
});
