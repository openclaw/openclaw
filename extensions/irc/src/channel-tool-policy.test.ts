// Irc tests cover the plugin group tool policy hook end to end.
import { describe, expect, it } from "vitest";
import { resolveGroupToolPolicy } from "../../../src/agents/agent-tools.policy.js";
import { setActivePluginRegistry } from "../../../src/plugins/runtime.js";
import { createTestRegistry } from "../../../src/test-utils/channel-plugins.js";
import { ircPlugin } from "./channel.js";

const owner = "owner!~owner@127.0.0.1";
const member = "member!~member@127.0.0.1";
const cfg = {
  channels: {
    irc: {
      host: "irc.example.test",
      nick: "bot",
      groups: {
        "#team": {
          tools: { deny: ["browser"] },
          toolsBySender: {
            "*": { deny: ["canary__*"] },
            [`id:${owner}`]: { deny: ["gateway"] },
          },
        },
      },
    },
  },
} as never;

function resolveFor(senderId: string) {
  return resolveGroupToolPolicy({
    config: cfg,
    sessionKey: "agent:main:irc:group:#team",
    messageProvider: "irc",
    groupId: "#team",
    senderId,
  });
}

describe("irc group tool policy hook", () => {
  it("keeps per-sender restrictions when the group also sets tools", () => {
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "irc", plugin: ircPlugin, source: "test" }]),
    );
    expect(resolveFor(member)).toEqual({ deny: ["canary__*"] });
    expect(resolveFor(owner)).toEqual({ deny: ["gateway"] });
  });
});
