import { expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { buildGatewaySessionRow } from "./session-utils-row.js";

const channelKey = "agent:main:mattermost:channel:chan-alpha";
const delivery: SessionEntry["delivery"] = {
  kind: "external",
  route: { channel: "mattermost" },
  context: { channel: "mattermost" },
  origin: { provider: "mattermost" },
};

it.each<{ name: string; key: string; entry: Partial<SessionEntry>; model: string }>([
  {
    name: "a mapped channel session",
    key: channelKey,
    entry: { groupId: "chan-alpha" },
    model: "gpt-5.6-luna",
  },
  {
    name: "the mapped channel after an explicit default reset",
    key: channelKey,
    entry: { groupId: "chan-alpha", modelOverrideSource: "default" },
    model: "gpt-5.6-luna",
  },
  {
    name: "a thread under the mapped channel",
    key: `${channelKey}:thread:root-1`,
    entry: { groupId: "chan-alpha", parentSessionKey: channelKey },
    model: "gpt-5.6-luna",
  },
  {
    name: "a thread keyed by its own id under the mapped parent",
    key: "agent:main:mattermost:channel:thread-1",
    entry: { groupId: "thread-1", parentSessionKey: channelKey },
    model: "gpt-5.6-luna",
  },
  {
    name: "an explicit session override over the mapping",
    key: channelKey,
    entry: { groupId: "chan-alpha", providerOverride: "openai", modelOverride: "gpt-5.5" },
    model: "gpt-5.5",
  },
  {
    name: "the agent default for an unmapped channel",
    key: "agent:main:mattermost:channel:chan-beta",
    entry: { groupId: "chan-beta" },
    model: "gpt-5.6-sol",
  },
])("selects the reply path's model for $name", async ({ key, entry, model }) => {
  await withOpenClawTestState(
    { scenario: "minimal", label: "row-channel-model" },
    async (state) => {
      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: state.workspaceDir, model: "openai/gpt-5.6-sol" } },
        channels: { modelByChannel: { mattermost: { "chan-alpha": "openai/gpt-5.6-luna" } } },
      };
      const stored: SessionEntry = {
        sessionId: "s-1",
        updatedAt: 1,
        chatType: "channel",
        delivery,
        ...entry,
      };
      const row = buildGatewaySessionRow({
        cfg,
        agentId: "main",
        key,
        entry: stored,
        store: { [key]: stored },
        storePath: state.statePath("agents", "main", "sessions", "sessions.json"),
        lightweightListRow: true,
      });
      expect(row).toMatchObject({ modelProvider: "openai", model });
    },
  );
});

it("keeps the last run's fallback model separate from the mapped selection", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", label: "row-channel-active" },
    async (state) => {
      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: state.workspaceDir, model: "openai/gpt-5.6-sol" } },
        channels: { modelByChannel: { mattermost: { "chan-alpha": "openai/gpt-5.6-luna" } } },
      };
      const entry: SessionEntry = {
        sessionId: "s-1",
        updatedAt: 1,
        chatType: "channel",
        groupId: "chan-alpha",
        delivery,
        modelProvider: "openai",
        model: "gpt-5.5",
        fallbackNotice: {
          kind: "active",
          selectedModel: "openai/gpt-5.6-luna",
          activeModel: "openai/gpt-5.5",
        },
      };
      const row = buildGatewaySessionRow({
        cfg,
        agentId: "main",
        key: channelKey,
        entry,
        store: { [channelKey]: entry },
        storePath: state.statePath("agents", "main", "sessions", "sessions.json"),
        lightweightListRow: true,
      });
      expect(row).toMatchObject({
        modelProvider: "openai",
        model: "gpt-5.6-luna",
        activeModelProvider: "openai",
        activeModel: "gpt-5.5",
      });
      expect(entry).toMatchObject({ modelProvider: "openai", model: "gpt-5.5" });
    },
  );
});
