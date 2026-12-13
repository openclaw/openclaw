import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { resolveCommandAuthorization } from "openclaw/plugin-sdk/command-auth-native";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { imessagePlugin } from "./channel.js";

function authorize(owner: string, sender: string) {
  const cfg: OpenClawConfig = { commands: { ownerAllowFrom: [owner] } };
  return resolveCommandAuthorization({
    ctx: {
      Provider: "imessage",
      Surface: "imessage",
      AccountId: "default",
      ChatType: "direct",
      From: `imessage:${sender}`,
      SenderId: sender,
    },
    cfg,
    commandAuthorized: true,
  });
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
  ])("matches a %s the way ingress normalizes handles", (_name, owner, sender) => {
    expect(authorize(owner, sender).senderIsOwner).toBe(true);
  });

  it("does not match a different handle", () => {
    expect(authorize("imessage:+15555550124", "+15555550123").senderIsOwner).toBe(false);
    expect(authorize("imessage:bob@icloud.com", "alice@icloud.com").senderIsOwner).toBe(false);
  });
});
