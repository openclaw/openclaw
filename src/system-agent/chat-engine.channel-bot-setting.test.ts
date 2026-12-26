import "./chat-engine.mocks.test-support.js";
import { afterEach, expect, it, vi } from "vitest";
import { createSystemAgentTool } from "../agents/tools/system-agent-tool.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { createChatEngine, useTempStateDir } from "./chat-engine.test-support.js";

afterEach(() => resetPluginRuntimeStateForTest());

it.each([false, true])(
  "checks a typed confirmation again before the bot setting is written: ended=%s",
  async (ended) => {
    useTempStateDir();
    const written = vi.fn();
    let requestEnded = false;
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: {
            ...createChannelTestPluginBase({ id: "telegram" }),
            botSettings: {
              describe: async () => ({
                accountId: "alerts",
                botId: "42",
                description: "Let @fixture_bot read every message.",
              }),
              apply: async (change: { assertCurrent: () => void }) => {
                requestEnded = ended;
                change.assertCurrent();
                written();
                return { summary: "Privacy mode is now off for @fixture_bot." };
              },
            },
          },
        },
      ]),
    );
    const engine = createChatEngine({
      runAgentTurn: async (params) => {
        await createSystemAgentTool({
          surface: params.surface,
          approvalArmed: params.approvalArmed,
          operatorApprovalOnly: params.operatorApprovalOnly,
          proposalRef: params.session.proposalRef,
        }).execute("propose-change", {
          action: "channel_bot_setting",
          channel: "telegram",
          setting: "read_all_group_messages",
          value: "on",
        });
        return { text: "Proposed." };
      },
    });
    await engine.handle("Let the bot read all group messages");
    const confirm = engine.handle("yes", {
      assertCurrent: () => {
        if (requestEnded) {
          throw new Error("This request has ended.");
        }
      },
    });
    const reply = await confirm;
    expect(reply.text).toContain(ended ? "This request has ended." : "Privacy mode is now off");
    expect(written).toHaveBeenCalledTimes(ended ? 0 : 1);
    await engine.dispose();
  },
);
