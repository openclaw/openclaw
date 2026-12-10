// Irc tests cover policy plugin behavior.
import { resolveChannelGroupPolicy } from "openclaw/plugin-sdk/channel-policy";
import { describe, expect, it } from "vitest";
import {
  resolveIrcGroupMatch,
  resolveIrcGroupRequireMention,
  resolveIrcGroupToolPolicy,
} from "./policy.js";

describe("irc policy", () => {
  it("matches direct and wildcard group entries", () => {
    const direct = resolveIrcGroupMatch({
      groups: {
        "#ops": { requireMention: false },
      },
      target: "#ops",
    });
    expect(direct.allowed).toBe(true);
    expect(
      resolveIrcGroupRequireMention({
        groups: { "#ops": { requireMention: false } },
        target: "#ops",
      }),
    ).toBe(false);

    const wildcard = resolveIrcGroupMatch({
      groups: {
        "*": { requireMention: true },
      },
      target: "#random",
    });
    expect(wildcard.allowed).toBe(true);
    expect(
      resolveIrcGroupRequireMention({
        groups: { "*": { requireMention: true } },
        target: "#random",
      }),
    ).toBe(true);
  });

  it("keeps case-insensitive group matching aligned with shared channel policy resolution", () => {
    const groups = {
      "#Ops": { requireMention: false },
      "#Hidden": { enabled: false },
      "*": { requireMention: true },
    };

    const inboundDirect = resolveIrcGroupMatch({ groups, target: "#ops" });
    const sharedDirect = resolveChannelGroupPolicy({
      cfg: { channels: { irc: { groups } } },
      channel: "irc",
      groupId: "#ops",
      groupIdCaseInsensitive: true,
    });
    expect(sharedDirect.allowed).toBe(inboundDirect.allowed);
    expect(sharedDirect.groupConfig?.requireMention).toBe(
      inboundDirect.groupConfig?.requireMention,
    );

    const inboundDisabled = resolveIrcGroupMatch({ groups, target: "#hidden" });
    const sharedDisabled = resolveChannelGroupPolicy({
      cfg: { channels: { irc: { groups } } },
      channel: "irc",
      groupId: "#hidden",
      groupIdCaseInsensitive: true,
    });
    expect(sharedDisabled.allowed).toBe(inboundDisabled.allowed);
    expect(inboundDisabled.groupConfig?.enabled).toBe(false);
  });

  it("uses exact keys before case-insensitive matches", () => {
    const groups = {
      "#Ops": { requireMention: false },
      "#ops": { requireMention: true },
    };

    expect(resolveIrcGroupRequireMention({ groups, target: "#ops" })).toBe(true);
  });

  it("falls through to wildcard fields when the matched field is unset", () => {
    const groups = {
      "#ops": { toolsBySender: { "*": { allow: ["sessions.list"] } } },
      "*": { requireMention: false, tools: { deny: ["exec"] } },
    };

    expect(resolveIrcGroupRequireMention({ groups, target: "#ops" })).toBe(false);
    // The matched group's own toolsBySender outranks the wildcard group's tools.
    expect(resolveIrcGroupToolPolicy({ groups, target: "#ops" })).toEqual({
      allow: ["sessions.list"],
    });
    expect(resolveIrcGroupToolPolicy({ groups, target: "#other" })).toEqual({
      deny: ["exec"],
    });
  });

  describe("group toolsBySender", () => {
    const owner = "owner!~owner@127.0.0.1";
    const member = "member!~member@127.0.0.1";
    const groups = {
      "#team": {
        tools: { deny: ["browser"] },
        toolsBySender: {
          "*": { deny: ["canary__*"] },
          [`id:${owner}`]: { deny: ["gateway"] },
        },
      },
    };

    it("applies the wildcard sender policy to non-owner senders even when group tools are set", () => {
      expect(resolveIrcGroupToolPolicy({ groups, target: "#team", senderId: member })).toEqual({
        deny: ["canary__*"],
      });
    });

    it("applies the owner's sender-specific policy", () => {
      expect(resolveIrcGroupToolPolicy({ groups, target: "#team", senderId: owner })).toEqual({
        deny: ["gateway"],
      });
    });

    it("matches channel-prefixed sender keys", () => {
      const prefixed = {
        "#team": { toolsBySender: { [`channel:irc:${owner}`]: { deny: ["gateway"] } } },
      };
      expect(
        resolveIrcGroupToolPolicy({ groups: prefixed, target: "#team", senderId: owner }),
      ).toEqual({
        deny: ["gateway"],
      });
    });

    it("falls back to group tools for trusted non-ingress work", () => {
      expect(
        resolveIrcGroupToolPolicy({
          groups,
          target: "#team",
          senderId: member,
          senderPolicyMode: "never",
        }),
      ).toEqual({ deny: ["browser"] });
    });

    it("uses group tools when no toolsBySender is configured", () => {
      expect(
        resolveIrcGroupToolPolicy({
          groups: { "#team": { tools: { deny: ["browser"] } } },
          target: "#team",
          senderId: member,
        }),
      ).toEqual({ deny: ["browser"] });
    });
  });
});
