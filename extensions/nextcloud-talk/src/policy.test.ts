// Nextcloud Talk tests cover group policy plugin behavior.
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import {
  resolveNextcloudTalkAllowlistMatch,
  resolveNextcloudTalkGroupRequireMention,
  resolveNextcloudTalkGroupToolPolicy,
} from "./policy.js";

describe("nextcloud-talk group policy", () => {
  it("keeps exact mention matching separate from slug-matched tools", () => {
    const cfg = {
      channels: {
        "nextcloud-talk": {
          rooms: {
            "team-room": {
              requireMention: false,
              tools: { allow: ["sessions.list"] },
            },
            "*": { requireMention: true, tools: { deny: ["exec"] } },
          },
        },
      },
    } as OpenClawConfig;
    const params = { cfg, groupId: "Team Room" };

    expect(resolveNextcloudTalkGroupRequireMention(params)).toBe(true);
    expect(resolveNextcloudTalkGroupToolPolicy(params)).toEqual({
      allow: ["sessions.list"],
    });
  });

  it("falls through to wildcard fields when the exact room field is unset", () => {
    const cfg = {
      channels: {
        "nextcloud-talk": {
          rooms: {
            "team-room": {},
            "*": { requireMention: false, tools: { deny: ["exec"] } },
          },
        },
      },
    } as OpenClawConfig;
    const params = { cfg, groupId: "team-room" };

    expect(resolveNextcloudTalkGroupRequireMention(params)).toBe(false);
    expect(resolveNextcloudTalkGroupToolPolicy(params)).toEqual({ deny: ["exec"] });
  });
});

describe("nextcloud-talk user allowlist comparison", () => {
  const prefixes = ["", "nc:", "nc-talk:", "nextcloud-talk:"];
  it.each(
    ["u176242", "user176242", "member176242"].flatMap((id) =>
      prefixes.flatMap((entryPrefix) =>
        prefixes.flatMap((senderPrefix) =>
          [false, true].flatMap((upperEntry) =>
            [false, true].flatMap((padded) =>
              [false, true].map((typedEntry) => ({
                id,
                entryPrefix,
                senderPrefix,
                upperEntry,
                padded,
                typedEntry,
              })),
            ),
          ),
        ),
      ),
    ),
  )(
    "preserves $id identity ($entryPrefix/$senderPrefix, upperEntry=$upperEntry, padded=$padded, typedEntry=$typedEntry)",
    ({ id, entryPrefix, senderPrefix, upperEntry, padded, typedEntry }) => {
      const render = (value: string, prefix: string, upper: boolean) => {
        const text = padded ? ` \t${prefix} \t${value}\t ` : `${prefix}${value}`;
        return upper ? text.toUpperCase() : text;
      };
      const entry = render(typedEntry ? `users/${id}` : id, entryPrefix, upperEntry);
      const senderId = render(typedEntry ? id : `users/${id}`, senderPrefix, !upperEntry);
      expect(resolveNextcloudTalkAllowlistMatch({ allowFrom: [entry], senderId })).toEqual({
        allowed: true,
        matchKey: `users/${id}`,
        matchSource: "id",
      });

      for (const otherId of [`${id}2`, `m${id}`]) {
        expect(
          resolveNextcloudTalkAllowlistMatch({
            allowFrom: [entry],
            senderId: render(`users/${otherId}`, senderPrefix, !upperEntry),
          }).allowed,
        ).toBe(false);
      }
      for (const kind of ["guests", "emails", "federated_users", "bots"]) {
        expect(
          resolveNextcloudTalkAllowlistMatch({
            allowFrom: [entry],
            senderId: render(`${kind}/${id}`, senderPrefix, !upperEntry),
          }).allowed,
        ).toBe(false);
        expect(
          resolveNextcloudTalkAllowlistMatch({
            allowFrom: [render(`${kind}/${id}`, entryPrefix, upperEntry)],
            senderId,
          }).allowed,
        ).toBe(false);
      }
    },
  );

  it.each([
    ["users/*", "users/bob", false],
    ["*", "users/bob", true],
  ])("matches %s against %s: %s", (entry, senderId, allowed) => {
    expect(resolveNextcloudTalkAllowlistMatch({ allowFrom: [entry], senderId }).allowed).toBe(
      allowed,
    );
  });
});
