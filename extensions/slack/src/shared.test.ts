import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { slackSetupPlugin } from "./channel.setup.js";
import { setSlackChannelAllowlist } from "./setup-shared.js";
import { slackPluginBase as plugin, slackConfigAdapter } from "./shared.js";
type SlackConfig = NonNullable<OpenClawConfig["channels"]>["slack"];
const config = (slack: SlackConfig): OpenClawConfig => ({ channels: { slack } });

it("owns Slack native command name overrides", () => {
  const resolve = (commandKey: string) =>
    plugin.commands?.resolveNativeCommandName?.({ commandKey, defaultName: commandKey });
  expect([resolve("status"), resolve("tts"), resolve("login")]).toEqual([
    "agentstatus",
    "tts",
    "login",
  ]);
});

it.each(["default", "work", "inherited", "explicit-default"])(
  "preserves saved channel rules when editing the %s account allowlist",
  (scope) => {
    const channels = {
      C123: {
        requireMention: false,
        users: ["U123"],
        systemPrompt: "Answer in one sentence.",
        tools: { deny: ["exec"] },
        toolsBySender: { "id:U123": { allow: ["read"] } },
        skills: ["research"],
      },
      C456: { enabled: false, users: ["U456"] },
      C789: { enabled: true },
      "*": { requireMention: true },
    };
    const cfg = config({
      channels:
        scope === "work" || scope === "explicit-default"
          ? { CROOT: { users: ["UROOT"] } }
          : channels,
      accounts: {
        work: scope === "work" ? { channels } : {},
        ...(scope === "explicit-default" ? { default: { channels } } : {}),
      },
    });
    const before = structuredClone(cfg);
    const accountId = scope === "default" || scope === "explicit-default" ? "default" : "work";
    const result = setSlackChannelAllowlist(
      cfg,
      accountId,
      ["C123", "CNEW", "*"],
      ["C123", "C456", "C789", "CNEW"].map((input) => ({ input, resolved: true, id: input })),
    );
    const slack = result.channels?.slack;
    const saved = scope === "default" ? slack?.channels : slack?.accounts?.[accountId]?.channels;
    expect(saved).toEqual({
      C123: channels.C123,
      C456: { enabled: false, users: ["U456"] },
      CNEW: { enabled: true },
      "*": { requireMention: true },
    });
    expect(cfg).toEqual(before);
    if (scope !== "default") {
      expect(slack?.channels).toEqual(before.channels?.slack?.channels);
    }
  },
);

describe("slackConfigAdapter", () => {
  it("clears user-identity credentials when deleting the root account", () => {
    const cfg = config({
      identity: "user",
      mode: "http",
      userToken: "test-user-token",
      signingSecret: "test-signing-secret",
      accounts: {
        work: {
          identity: "user",
          userToken: "test-work-user-token",
          appToken: "test-work-app-token",
        },
      },
    });

    const next = slackConfigAdapter.deleteAccount?.({ cfg, accountId: "default" });

    expect(next?.channels?.slack?.userToken).toBeUndefined();
    expect(next?.channels?.slack?.signingSecret).toBeUndefined();
    expect(next?.channels?.slack?.accounts?.work).toMatchObject({
      userToken: "test-work-user-token",
      appToken: "test-work-app-token",
    });
  });

  it("keeps read-only accessors from resolving token SecretRefs", () => {
    const provider = (name: string) => ({
      source: "file" as const,
      path: `/tmp/openclaw-missing-slack-${name}-token`,
      mode: "singleValue" as const,
    });
    const cfg = {
      secrets: {
        providers: {
          slack_bot: provider("bot"),
          slack_app: provider("app"),
        },
      },
      ...config({
        botToken: { source: "file", provider: "slack_bot", id: "value" },
        appToken: { source: "file", provider: "slack_app", id: "value" },
        allowFrom: ["U123"],
        defaultTo: "C123",
      }),
    };

    for (const adapter of [slackConfigAdapter, slackSetupPlugin.config]) {
      expect(adapter.resolveAllowFrom?.({ cfg, accountId: "default" })).toEqual(["U123"]);
      expect(adapter.resolveDefaultTo?.({ cfg, accountId: "default" })).toBe("C123");
    }
  });
});
