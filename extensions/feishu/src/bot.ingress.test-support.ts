import {
  consumeChannelAdmissionEvidence,
  readChannelContextAdmissionEvidence,
  withRegisteredChannelIngress,
} from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { createRuntimeEnv } from "openclaw/plugin-sdk/plugin-test-runtime";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it, type Mock } from "vitest";
import type { ClawdbotConfig, PluginRuntime } from "../runtime-api.js";
import { resolveFeishuAccount } from "./accounts.js";
import { handleFeishuMessage } from "./bot.js";
import { createFeishuTestConfig, createFeishuTestEvent } from "./bot.test-support.js";
import { feishuPlugin } from "./channel.js";
import { assertFeishuChatReadAllowed, canEnumerateAllFeishuGroups } from "./read-policy.js";
import { setFeishuRuntime } from "./runtime.js";

type TestConfig = Parameters<typeof createFeishuTestConfig>[0];

export function registerFeishuIngressTests({
  getRuntime,
  setConfig,
  dispatchReply,
  receiveConfigured,
}: {
  getRuntime: () => PluginRuntime;
  setConfig: (cfg: ClawdbotConfig) => void;
  dispatchReply: Mock;
  receiveConfigured: (
    event: Parameters<typeof createFeishuTestEvent>[0],
    cfg: ClawdbotConfig,
  ) => Promise<unknown>;
}) {
  function installIngress(runtime: PluginRuntime) {
    const botRuntime = getRuntime();
    botRuntime.channel.inbound.ingress = runtime.channel.inbound.ingress;
    botRuntime.channel.inbound.buildContext = runtime.channel.inbound.buildContext;
    botRuntime.channel.routing.resolveAgentRoute = runtime.channel.routing.resolveAgentRoute;
    setFeishuRuntime(botRuntime);
  }

  it("retains host admission for a DM with distinct sender and chat IDs", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = createFeishuTestConfig(
        { dmPolicy: "allowlist", allowFrom: ["ou_sender"] },
        { session: { dmScope: "per-channel-peer" } },
      );
      await withRegisteredChannelIngress(
        { plugin: feishuPlugin, config: cfg, setRuntime: setFeishuRuntime },
        async (runtime) => {
          installIngress(runtime);
          await receiveConfigured(
            { messageId: "msg-dm-admission", senderOpenId: "ou_sender", chatId: "oc_chat" },
            cfg,
          );
          const context = dispatchReply.mock.calls[0]?.[0].ctx;
          expect(context).toMatchObject({
            SessionKey: "agent:main:feishu:direct:ou_sender",
            SenderId: "ou_sender",
            MessageSid: "msg-dm-admission",
            NativeChannelId: "oc_chat",
          });
          expect(
            consumeChannelAdmissionEvidence(readChannelContextAdmissionEvidence(context)),
          ).toMatchObject({
            ingressState: "present",
            invoker: {
              state: "present",
              kind: "person",
              rawPrincipalRef: JSON.stringify(["feishu", "default", "ou_sender"]),
            },
            decisionCoverage: "enforced",
          });
        },
      );
    });
  });

  it.each<{
    name: string;
    feishu: TestConfig;
    defaultPolicy?: "open" | "allowlist" | "disabled";
    accountId?: string;
    accountPolicy?: "open" | "allowlist" | "disabled";
    allowed: boolean;
  }>([
    { name: "omitted policy", feishu: {}, allowed: false },
    {
      name: "explicit open",
      feishu: { groupPolicy: "open" },
      accountPolicy: "open",
      allowed: true,
    },
    {
      name: "explicit allowlist",
      feishu: { groupPolicy: "allowlist" },
      accountPolicy: "allowlist",
      allowed: false,
    },
    {
      name: "explicit disabled",
      feishu: { groupPolicy: "disabled", groups: { oc_policy: {} } },
      accountPolicy: "disabled",
      allowed: false,
    },
    { name: "global open", feishu: {}, defaultPolicy: "open", allowed: true },
    { name: "global allowlist", feishu: {}, defaultPolicy: "allowlist", allowed: false },
    { name: "global disabled", feishu: {}, defaultPolicy: "disabled", allowed: false },
    {
      name: "channel overrides global",
      feishu: { groupPolicy: "allowlist" },
      defaultPolicy: "open",
      accountPolicy: "allowlist",
      allowed: false,
    },
    {
      name: "account opens channel allowlist",
      feishu: { groupPolicy: "allowlist", accounts: { work: { groupPolicy: "open" } } },
      accountId: "work",
      accountPolicy: "open",
      allowed: true,
    },
    {
      name: "account restricts channel open",
      feishu: { groupPolicy: "open", accounts: { work: { groupPolicy: "allowlist" } } },
      accountId: "work",
      accountPolicy: "allowlist",
      allowed: false,
    },
    {
      name: "account inherits omitted policy",
      feishu: { accounts: { work: {} } },
      accountId: "work",
      allowed: false,
    },
    {
      name: "account disables global open",
      feishu: { accounts: { work: { groupPolicy: "disabled" } } },
      defaultPolicy: "open",
      accountId: "work",
      accountPolicy: "disabled",
      allowed: false,
    },
    { name: "listed group", feishu: { groupAllowFrom: ["oc_policy"] }, allowed: true },
    { name: "explicit group", feishu: { groups: { oc_policy: {} } }, allowed: true },
    { name: "wildcard defaults", feishu: { groups: { "*": {} } }, allowed: false },
    {
      name: "disabled group",
      feishu: { groupPolicy: "open", groups: { oc_policy: { enabled: false } } },
      accountPolicy: "open",
      allowed: false,
    },
  ])(
    "uses loaded $name for inbound and read admission",
    async ({ name, feishu, defaultPolicy, accountId, accountPolicy, allowed }) => {
      await withOpenClawTestState({ prefix: "feishu-group-policy-" }, async (state) => {
        await state.writeConfig(
          createFeishuTestConfig(
            {
              appId: "cli_policy",
              appSecret: "secret_policy",
              requireMention: false,
              resolveSenderNames: false,
              ...feishu,
            },
            {
              plugins: { allow: ["feishu"], entries: { feishu: { enabled: true } } },
              ...(defaultPolicy ? { channels: { defaults: { groupPolicy: defaultPolicy } } } : {}),
            },
          ),
        );
        const cfg = await captureRuntimeConfigAsyncReader({ observe: false })();
        const account = resolveFeishuAccount({ cfg, accountId });
        expect(cfg.channels?.feishu?.groupPolicy).toBe(feishu.groupPolicy);
        expect(account.config.groupPolicy).toBe(accountPolicy);
        const read = () =>
          assertFeishuChatReadAllowed({
            cfg,
            account,
            chatId: "oc_policy",
            chatType: "group",
            ctx: {},
          });
        if (allowed) {
          expect(read()).toBe("oc_policy");
        } else {
          expect(read).toThrow("Feishu read target is not allowed.");
        }
        expect(canEnumerateAllFeishuGroups(cfg, account)).toBe(
          (accountPolicy ?? defaultPolicy) === "open",
        );
        await withRegisteredChannelIngress(
          { plugin: feishuPlugin, config: cfg, setRuntime: setFeishuRuntime },
          async (runtime) => {
            setConfig(cfg);
            installIngress(runtime);
            const output = createRuntimeEnv();
            await handleFeishuMessage({
              cfg,
              accountId,
              runtime: output,
              event: createFeishuTestEvent({
                messageId: `msg-policy-${name}`,
                senderOpenId: "ou_sender",
                chatId: "oc_policy",
                chatType: "group",
              }),
            });
            expect(output.error).not.toHaveBeenCalled();
            expect(dispatchReply).toHaveBeenCalledTimes(allowed ? 1 : 0);
            if (!allowed) {
              expect(output.log).toHaveBeenCalledWith(
                expect.stringMatching(/group oc_policy (?:not in groupAllowFrom|is disabled)/),
              );
            }
          },
        );
      });
    },
  );

  it("keeps default mention gating for a listed group with loaded omitted policy", async () => {
    await withOpenClawTestState({ prefix: "feishu-group-mention-" }, async (state) => {
      await state.writeConfig(
        createFeishuTestConfig(
          {
            appId: "cli_policy",
            appSecret: "secret_policy",
            resolveSenderNames: false,
            groupAllowFrom: ["oc_listed"],
          },
          { plugins: { allow: ["feishu"], entries: { feishu: { enabled: true } } } },
        ),
      );
      const cfg = await captureRuntimeConfigAsyncReader({ observe: false })();
      const account = resolveFeishuAccount({ cfg });
      expect(cfg.channels?.feishu?.groupPolicy).toBeUndefined();
      expect(account.config.groupPolicy).toBeUndefined();
      expect(account.config.requireMention).toBeUndefined();
      await withRegisteredChannelIngress(
        { plugin: feishuPlugin, config: cfg, setRuntime: setFeishuRuntime },
        async (runtime) => {
          setConfig(cfg);
          installIngress(runtime);
          const output = createRuntimeEnv();
          for (const mentioned of [false, true]) {
            await handleFeishuMessage({
              cfg,
              botOpenId: "ou_bot",
              runtime: output,
              event: createFeishuTestEvent({
                messageId: `msg-default-mention-${mentioned}`,
                senderOpenId: "ou_sender",
                chatId: "oc_listed",
                chatType: "group",
                text: mentioned ? "@_bot hello" : "hello",
                message: mentioned
                  ? { mentions: [{ key: "@_bot", id: { open_id: "ou_bot" }, name: "Bot" }] }
                  : {},
              }),
            });
            expect(output.error).not.toHaveBeenCalled();
            expect(dispatchReply).toHaveBeenCalledTimes(mentioned ? 1 : 0);
          }
          expect(output.log).toHaveBeenCalledWith(
            expect.stringContaining("message in group oc_listed did not mention bot"),
          );
          expect(dispatchReply.mock.calls[0]?.[0].ctx).toMatchObject({
            GroupRequireMention: true,
            WasMentioned: true,
          });
        },
      );
    });
  });
}
