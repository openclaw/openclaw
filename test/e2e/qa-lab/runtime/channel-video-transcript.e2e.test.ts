import path from "node:path";
import { expect, it } from "vitest";
import {
  createQaGatewayChild,
  startQaMockOpenAiServer,
  type MockOpenAiRequestSnapshot,
} from "../../../../extensions/qa-lab/api.js";
import { createQaPreparedRepoCliCommand } from "../../../helpers/qa-prepared-repo-cli.js";
import { connectOperator, messageRole, messageText } from "./agent-session.test-support.js";
import { withFixturePlugin } from "./fixture-plugin-config.js";

it(
  "persists only the original video caption from WhatsApp and iMessage while the provider sees the notice",
  { timeout: 180_000 },
  async () => {
    const root = process.cwd();
    const fixtureId = "channel-video-ingress";
    const fixtureDir = path.join(root, "test/e2e/qa-lab/runtime/fixtures", fixtureId);
    const mock = await startQaMockOpenAiServer();
    const owner = createQaGatewayChild();
    let client: Awaited<ReturnType<typeof connectOperator>> | undefined;
    try {
      const gw = await owner.start({
        repoRoot: root,
        command: createQaPreparedRepoCliCommand(root),
        providerMode: "mock-openai",
        providerBaseUrl: mock.baseUrl + "/v1",
        primaryModel: "mock-openai/gpt-5.6-luna",
        alternateModel: "mock-openai/gpt-5.6-luna-alt",
        controlUiEnabled: false,
        transport: { requiredPluginIds: [], createGatewayConfig: () => ({}) },
        transportBaseUrl: "http://127.0.0.1:1",
        mutateConfig: (cfg) =>
          withFixturePlugin(
            { ...cfg, session: { ...cfg.session, dmScope: "per-channel-peer" } },
            fixtureDir,
            fixtureId,
          ),
      });
      client = await connectOperator(gw, "Channel video fixture");
      for (const [channel, caption] of [
        ["whatsapp", "Can you review this clip?"],
        ["imessage", "What is in this video?"],
      ] as const) {
        await gw.call(fixtureId + ".receive", { channel }, { timeoutMs: 60_000 });
        const { sessions } = await client.request<{ sessions: { key: string }[] }>(
          "sessions.list",
          {},
        );
        const key = sessions.find((s) => s.key.includes(":" + channel + ":"))?.key;
        expect(key).toBeDefined();
        const { messages } = await client.request<{ messages: unknown[] }>("chat.history", {
          sessionKey: key,
          limit: 4,
        });
        const requests: MockOpenAiRequestSnapshot[] = await (
          await fetch(mock.baseUrl + "/debug/requests")
        ).json();
        expect(
          requests.some(
            (r) =>
              r.allInputText.includes(caption) &&
              r.allInputText.includes(
                "[Video attachment not analyzed: no video-understanding model is configured]",
              ),
          ),
        ).toBe(true);
        expect
          .soft(messages.filter((m) => messageRole(m) === "user").map(messageText), channel)
          .toEqual([caption]);
      }
      await gw.call(
        fixtureId + ".receive",
        { channel: "whatsapp", kind: "image" },
        { timeoutMs: 60_000 },
      );
      const { sessions } = await client.request<{ sessions: { key: string }[] }>(
        "sessions.list",
        {},
      );
      const key = sessions.find((session) => session.key.includes(":whatsapp:"))?.key;
      expect(key).toBeDefined();
      const { messages } = await client.request<{ messages: unknown[] }>("chat.history", {
        sessionKey: key,
        limit: 8,
      });
      expect(
        messages.find((m) => messageRole(m) === "user" && messageText(m) === "Portrait photo"),
      ).toMatchObject({
        __openclaw: { media: [{ width: 296, height: 640 }] },
      });
    } finally {
      client?.stop();
      try {
        await owner.stop();
      } finally {
        await mock.stop();
      }
    }
  },
);
