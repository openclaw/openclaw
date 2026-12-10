// Irc tests cover the plugin group tool policy hook that core consults before its generic fallback.
import { describe, expect, it } from "vitest";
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

function resolveFor(senderId: string, senderPolicyMode?: "always" | "never") {
  return ircPlugin.groups?.resolveToolPolicy?.({
    cfg,
    groupId: "#team",
    senderId,
    senderPolicyMode,
  });
}

describe("irc group tool policy hook", () => {
  it("keeps per-sender restrictions when the group also sets tools", () => {
    expect(resolveFor(member)).toEqual({ deny: ["canary__*"] });
    expect(resolveFor(owner)).toEqual({ deny: ["gateway"] });
  });

  it("falls back to group tools for trusted non-ingress work", () => {
    expect(resolveFor(member, "never")).toEqual({ deny: ["browser"] });
  });
});
