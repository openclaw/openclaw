import { expect, it } from "vitest";
import { signalPlugin } from "../extensions/signal/api.js";
import { resolveSignalAccessState, setSignalRuntime } from "../extensions/signal/test-api.js";
import { whatsappPlugin } from "../extensions/whatsapp/api.js";
import {
  resolveWhatsAppInboundPolicy,
  resolveWhatsAppIngressAccess,
  setWhatsAppRuntime,
} from "../extensions/whatsapp/test-api.js";
import { getCommandOwnerAuthority } from "../src/auto-reply/command-owner-authority.js";
import { getRequesterProfile } from "../src/auto-reply/requester-profile.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
  withTestChannelRegistry,
} from "../src/channels/message-access/host-ingress.test-support.js";
import { createCommandOwnerTestRoles } from "../src/channels/message-access/operator-authority.test-support.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { createPluginRuntimeMock } from "../src/plugin-sdk/test-helpers/plugin-runtime-mock.js";
import { linkUserChannelIdentity } from "../src/state/user-channel-identities.js";
import { publishCanonicalUserChannelPolicy } from "../src/state/user-channel-identity-operations.js";
import { ensureProfileForEmail } from "../src/state/user-profiles.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";

it.each(["signal", "whatsapp"] as const)(
  "%s binds the linked member's scopes without changing configured command ownership",
  async (channelId) => {
    await withTestChannelRegistry(
      (channelId === "signal" ? signalPlugin : whatsappPlugin) as Parameters<
        typeof withTestChannelRegistry
      >[0],
      () =>
        withOpenClawTestState({ scenario: "minimal" }, async () => {
          const configured = "+15550001111";
          const linkedOnly = "+15550002222";
          const unlinked = "+15550003333";
          const open = { dmPolicy: "open" as const, allowFrom: ["*"] };
          const cfg: OpenClawConfig = {
            channels: { whatsapp: open },
            commands: { ownerAllowFrom: [configured, unlinked].map((id) => `${channelId}:${id}`) },
            gateway: { roles: createCommandOwnerTestRoles() },
          };
          await publishCanonicalUserChannelPolicy(cfg.gateway, cfg.commands?.ownerAllowFrom);
          const profile = ensureProfileForEmail("member@example.test");
          for (const senderId of [configured, linkedOnly]) {
            linkUserChannelIdentity(profile.id, { channelId, accountId: "default", senderId });
          }
          const host = createHostIngressFixture(channelId, cfg);
          const runtime = createPluginRuntimeMock();
          runtime.channel.inbound.ingress = host.ingress;
          if (channelId === "signal") {
            setSignalRuntime(runtime);
          } else {
            setWhatsAppRuntime(runtime);
          }
          for (const senderId of [configured, linkedOnly, unlinked]) {
            const message = ingressMessage(
              channelId,
              `agent:main:${channelId}:direct:${senderId}`,
              senderId,
              {
                conversation: { kind: "direct", id: senderId },
              },
            );
            const { contextBinding } = ingressInput(message);
            const channelIngress =
              channelId === "signal"
                ? await resolveSignalAccessState({
                    ...open,
                    cfg,
                    accountId: "default",
                    groupPolicy: "disabled",
                    groupAllowFrom: [],
                    sender: { kind: "phone", raw: senderId, e164: senderId },
                    readStoreAllowFrom: async () => [],
                    contextBinding,
                  })
                : await resolveWhatsAppIngressAccess({
                    cfg,
                    policy: resolveWhatsAppInboundPolicy({ cfg }),
                    isGroup: false,
                    conversationId: senderId,
                    senderId,
                    contextBinding,
                  });
            expect(channelIngress.senderAccess.allowed).toBe(true);
            const ctx = host.buildContext({ ...message, channelIngress });
            const owner = getCommandOwnerAuthority(ctx);
            expect(owner?.isCurrent()).toBe(senderId === linkedOnly ? undefined : true);
            expect(owner?.operatorAuthority).toBeUndefined();
            const requester = getRequesterProfile(ctx);
            if (senderId === unlinked) {
              expect(requester).toBeUndefined();
            } else {
              expect(requester?.id).toBe(profile.id);
              expect(requester?.operatorAuthority?.scopes).toEqual([
                "operator.read",
                "operator.write",
              ]);
            }
          }
        }),
    );
  },
);
