import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentBindingMatch } from "../config/types.agents.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { resolveRequesterOriginForChild } from "./spawn-requester-origin.js";

type Request = Parameters<typeof resolveRequesterOriginForChild>[0];
const binding = (
  channel: string,
  accountId: string,
  peer?: AgentBindingMatch["peer"],
  scope: Pick<AgentBindingMatch, "guildId" | "roles"> = {},
) => ({
  type: "route" as const,
  agentId: "bot-alpha",
  match: { channel, accountId, ...(peer ? { peer } : {}), ...scope },
});
const peer = (id: string, kind: NonNullable<AgentBindingMatch["peer"]>["kind"] = "channel") => ({
  kind,
  id,
});
const matrixDefault = binding("matrix", "bot-alpha-default");
const matrixRoom = binding("matrix", "bot-alpha-room-a", peer("!roomA:example.org"));
const matrixWildcard = binding("matrix", "bot-alpha-wildcard", peer("*"));
function resolve(
  params: Pick<Request, "cfg" | "requesterChannel" | "requesterTo"> & Partial<Request>,
) {
  return resolveRequesterOriginForChild({
    targetAgentId: "bot-alpha",
    requesterAgentId: "main",
    requesterAccountId: "bot-beta",
    ...params,
  });
}
function expectOrigin(params: Parameters<typeof resolve>[0], accountId: string) {
  const origin = resolve(params);
  expect(origin?.channel).toBe(params.requesterChannel);
  expect(origin?.accountId).toBe(accountId);
  expect(origin?.to).toBe(params.requesterTo);
}

describe("resolveRequesterOriginForChild", () => {
  it.each([
    {
      name: "prefers exact peer binding over wildcard and channel-only bindings",
      requesterTo: "!roomA:example.org",
      expected: "bot-alpha-room-a",
      bindings: [matrixDefault, matrixWildcard, matrixRoom],
    },
    {
      name: "falls back to channel-only binding when peer does not match",
      requesterTo: "!roomB:example.org",
      expected: "bot-alpha-default",
      bindings: [matrixDefault, matrixRoom],
    },
    {
      name: "treats wildcard peer binding as match-any and beats channel-only",
      requesterTo: "!anyRoom:example.org",
      expected: "bot-alpha-wildcard",
      bindings: [matrixDefault, matrixWildcard],
    },
    {
      name: "uses requester roles for role-scoped target-agent accounts",
      requesterChannel: "discord",
      requesterTo: "channel:ops",
      requesterGroupSpace: "guild-current",
      requesterMemberRoleIds: ["admin"],
      expected: "bot-alpha-admin",
      bindings: [
        binding("discord", "bot-alpha-other-guild", peer("channel:ops"), {
          guildId: "guild-other",
        }),
        binding("discord", "bot-alpha-default"),
        binding("discord", "bot-alpha-admin", peer("channel:ops"), {
          guildId: "guild-current",
          roles: ["admin"],
        }),
      ],
    },
    {
      name: "strips channel-side prefixes before bound-account lookup",
      requesterTo: "room:!exampleRoomId:example.org",
      expected: "bot-alpha",
      bindings: [binding("matrix", "bot-alpha", peer("!exampleRoomId:example.org"))],
    },
    {
      name: "classifies Matrix room:@user targets as direct, not channel",
      requesterTo: "room:@other-user:example.org",
      expected: "bot-alpha-dm",
      bindings: [
        binding("matrix", "bot-alpha-wrong-kind", peer("@other-user:example.org")),
        binding("matrix", "bot-alpha-dm", peer("@other-user:example.org", "direct")),
      ],
    },
    {
      name: "preserves the caller account for same-agent subagent spawns",
      requesterAccountId: "bot-alpha-adhoc",
      requesterAgentId: "bot-alpha",
      requesterTo: "!someRoom:example.org",
      expected: "bot-alpha-adhoc",
      bindings: [matrixDefault],
    },
  ])("selects target account: $name", ({ name: _name, bindings, expected, ...request }) => {
    expectOrigin(
      {
        requesterChannel: "matrix",
        ...request,
        cfg: { bindings },
      },
      expected,
    );
  });

  it.each([
    ["channel:conversation-a", "qa-channel", "channel", "channel:conversation-a"],
    ["dm:conversation-a", "qa-channel", "direct", "dm:conversation-a"],
    ["thread:conversation-a/thread-a", "qa-channel", "channel", "thread:conversation-a/thread-a"],
    ["conversation:a:1:team-thread", "msteams", "channel", "a:1:team-thread"],
    ["channel:@ops", "qa-channel", "channel", "channel:@ops"],
    ["line:group:U123example", "line", "group", "U123example"],
  ] as const)("resolves wrapped or canonical %s as %s/%s peer %s", (to, channel, kind, peerId) => {
    expectOrigin(
      {
        cfg: { bindings: [binding(channel, "bot-alpha", peer(peerId, kind))] },
        requesterChannel: channel,
        requesterTo: to,
      },
      "bot-alpha",
    );
  });

  it.each([
    ["telegram:5550001", "42", undefined, undefined, "bot-beta"],
    ["tg:5550001", 42, "direct", undefined, "bot-beta"],
    ["telegram:5550001:topic:42", undefined, undefined, undefined, "bot-beta"],
    ["telegram:5550001:topic:42", "not-a-topic", undefined, undefined, "bot-beta"],
    ["telegram:5550001:direct-topic:42", undefined, undefined, undefined, "bot-alpha"],
    ["telegram:5550001", "not-a-topic", "direct", undefined, "bot-alpha"],
    ["telegram:5550001", "0", "direct", undefined, "bot-alpha"],
    ["telegram:5550001", "-1", "direct", undefined, "bot-alpha"],
    ["telegram:5550001", "1.5", "direct", undefined, "bot-alpha"],
    ["telegram:5550001", "direct-topic:42", "direct", undefined, "bot-alpha"],
    ["telegram:5550001", "42", "group", undefined, "bot-beta"],
    ["telegram:tg:-1001234567890", "42", "direct", undefined, "bot-alpha"],
    ["group:-1001234567890", "42", "direct", undefined, "bot-alpha"],
    ["telegram:@alice", "42", "direct", undefined, "bot-beta"],
    ["tg:@alice", "42", undefined, "telegram:@alice", "bot-beta"],
    ["telegram:@otherchat", "42", undefined, "telegram:5550001", "bot-alpha"],
    ["telegram:@publicforum", "42", undefined, undefined, "bot-alpha"],
    ["telegram:5550001", undefined, "direct", undefined, "bot-alpha"],
  ] as const)("classifies telegram %s (%s, %s, %s -> %s)", (requesterTo, tid, ct, sTo, exp) => {
    const cfg = { bindings: [binding("telegram", "bot-alpha")] };
    const delivery =
      sTo && normalizeSessionDeliveryState({ context: { channel: "telegram", to: sTo } });
    const requesterSessionEntry = delivery ? { chatType: "direct" as const, delivery } : undefined;
    const base = { cfg, requesterChannel: "telegram", requesterTo, requesterThreadId: tid };
    const origin = resolve({ ...base, requesterChatType: ct, requesterSessionEntry });
    expect([origin?.accountId, origin?.threadId]).toEqual([exp, tid]);
  });

  it.each([
    ["telegram", "telegram:5550001", "  ", undefined],
    ["discord", "user:5550001", "bot-beta", undefined],
    ["slack", "conv-a", "bot-beta", "conv-a"],
    ["slack", "dm:conv-a", "bot-beta", "conv-a"],
    ["matrix", "matrix:channel:@alice:example.org", "bot-beta", "@alice:example.org"],
  ] as const)("keeps bound lookup for %s %s", (ch, to, acct, id) => {
    const cfg = { bindings: [binding(ch, "bot-alpha", id ? peer(id, "direct") : undefined)] };
    const base = { cfg, requesterChannel: ch, requesterAccountId: acct, requesterTo: to };
    expectOrigin({ ...base, requesterThreadId: "42", requesterChatType: "group" }, "bot-alpha");
  });

  it("keeps spawns working with legacy Telegram plugin overrides and skips same-agent loads", () => {
    const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "telegram-legacy-api-"));
    const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "telegram-skip-load-"));
    const marker = path.join(probeRoot, "loaded");
    const withOverride = (rootDir: string, run: () => void) =>
      withPluginRuntimeRegistryScope(
        {
          ...createEmptyPluginRegistry(),
          plugins: [
            createPluginRecord({
              id: "telegram",
              rootDir,
              source: path.join(rootDir, "index.js"),
              channelIds: ["telegram"],
            }),
          ],
        },
        run,
      );
    try {
      fs.writeFileSync(
        path.join(legacyRoot, "session-key-api.js"),
        "export const resolveSessionConversation = () => null;\n",
      );
      fs.writeFileSync(
        path.join(probeRoot, "session-key-api.js"),
        `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "1");\n`,
      );
      const cfg = { bindings: [binding("telegram", "bot-alpha")] };
      const req = {
        cfg,
        requesterChannel: "telegram",
        requesterTo: "telegram:5550001",
        requesterThreadId: "42",
        requesterChatType: "direct" as const,
      };
      withOverride(legacyRoot, () => expectOrigin(req, "bot-alpha"));
      withOverride(probeRoot, () =>
        expectOrigin({ ...req, targetAgentId: "main", requesterAgentId: "main" }, "bot-beta"),
      );
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(legacyRoot, { recursive: true, force: true });
      fs.rmSync(probeRoot, { recursive: true, force: true });
    }
  });
});
