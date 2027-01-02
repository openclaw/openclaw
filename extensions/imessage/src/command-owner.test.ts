import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { resolveCommandAuthorizationAsync } from "openclaw/plugin-sdk/command-auth-native";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { imessagePlugin } from "./channel.js";

function authorize(sender: string, commands: OpenClawConfig["commands"]) {
  return resolveCommandAuthorizationAsync({
    ctx: {
      Provider: "imessage",
      Surface: "imessage",
      AccountId: "default",
      ChatType: "direct",
      From: `imessage:${sender}`,
      SenderId: sender,
    },
    cfg: { commands },
    commandAuthorized: true,
  });
}

function authorizeOwner(owner: string, sender: string) {
  return authorize(sender, { ownerAllowFrom: [owner] });
}

describe("iMessage command owners", () => {
  beforeEach(() => {
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "imessage", plugin: imessagePlugin, source: "test" }]),
    );
  });
  afterEach(() => resetPluginRuntimeStateForTest());

  it.each([
    ["formatted phone owner", "imessage:+1 (555) 555-0123", "+15555550123"],
    ["mixed-case email owner", "imessage:Alice@iCloud.com", "alice@icloud.com"],
    ["mixed-case sender", "imessage:alice@icloud.com", "Alice@iCloud.com"],
    ["exact phone owner", "imessage:+15555550123", "+15555550123"],
  ])("matches a %s the way ingress normalizes handles", async (_name, owner, sender) => {
    expect((await authorizeOwner(owner, sender)).senderIsOwner).toBe(true);
  });

  it("does not match a different handle", async () => {
    expect((await authorizeOwner("imessage:+15555550124", "+15555550123")).senderIsOwner).toBe(
      false,
    );
    expect(
      (await authorizeOwner("imessage:bob@icloud.com", "alice@icloud.com")).senderIsOwner,
    ).toBe(false);
  });

  it("does not turn a prefixed wildcard into an allow-all command entry", async () => {
    const commands = { allowFrom: { imessage: ["imessage:*", "imessage:+15555550124"] } };
    expect((await authorize("+15555550123", commands)).isAuthorizedSender).toBe(false);
    expect((await authorize("+1 (555) 555-0124", commands)).isAuthorizedSender).toBe(true);
  });

  it("keeps a literal wildcard command entry", async () => {
    const commands = { allowFrom: { imessage: ["*"] } };
    expect((await authorize("+15555550123", commands)).isAuthorizedSender).toBe(true);
  });
});

describe("iMessage allowlist edits", () => {
  const { allowlist, config } = imessagePlugin;

  it.each([
    ["dm", "allowFrom", "Alice@iCloud.com"],
    ["dm", "allowFrom", "imessage:+1 (555) 555-0123"],
    ["group", "groupAllowFrom", "chat:123"],
    ["dm", "allowFrom", "imessage:*"],
  ] as const)("removes a listed %s entry (%s: %s)", async (scope, key, stored) => {
    const parsedConfig = { channels: { imessage: { [key]: [stored, "+15555550199"] } } };
    const [listed] = config.formatAllowFrom!({
      cfg: {},
      accountId: "default",
      allowFrom: [stored],
    });
    const result = await allowlist?.applyConfigEdit?.({
      cfg: {},
      parsedConfig,
      accountId: "default",
      scope,
      action: "remove",
      entry: listed ?? "",
    });
    expect(result).toMatchObject({ kind: "ok", changed: true });
    expect(parsedConfig.channels.imessage[key]).toEqual(["+15555550199"]);
  });
});
