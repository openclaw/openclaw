import { expect, it } from "vitest";
import { whatsappPlugin } from "../extensions/whatsapp/api.js";
import { isConfiguredCommandOwner } from "../src/auto-reply/command-owner-facts.js";
import { withFastReplyConfig } from "../src/auto-reply/reply/get-reply-fast-path.test-support.js";
import { getReplyFromConfig } from "../src/auto-reply/reply/get-reply.js";
import { withTestChannelRegistry } from "../src/channels/message-access/host-ingress.test-support.js";
import { setRuntimeConfigSnapshot } from "../src/config/runtime-snapshot.js";
import { loadSessionEntry, replaceSessionEntry } from "../src/config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";

const group = "1203630@g.us";
const sessionKey = "agent:main:whatsapp:group:1203630@g.us:thread:whatsapp-account-work";

type OwnerCase = {
  owner: string;
  sender: string;
  saved: "always" | "mention";
  ownerAccount?: string;
};

it.each<OwnerCase>([
  { owner: "+5511987654321", sender: "+551187654321", saved: "always" },
  { owner: "+551187654321", sender: "+5511987654321", saved: "always" },
  { owner: "+5511987654321", sender: "+551187654322", saved: "mention" },
  { owner: "+15550001111", sender: "+15550001111", saved: "always" },
  { owner: "+5511987654321", sender: "+551187654321", saved: "mention", ownerAccount: "other" },
  { owner: "+5511987654321", sender: "551187654321@lid", saved: "mention" },
])(
  "persists $saved for WhatsApp owner $owner and sender $sender",
  async ({ owner, sender, saved, ownerAccount = "work" }) => {
    await withTestChannelRegistry(whatsappPlugin, async () => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const storePath = state.path("sessions.json");
        const cfg: OpenClawConfig = {
          agents: { defaults: { workspace: state.workspaceDir } },
          channels: { whatsapp: { accounts: { work: { allowFrom: [owner] } } } },
          commands: { text: true, ownerAllowFrom: [`account:whatsapp:${ownerAccount}:${owner}`] },
          session: { store: storePath },
        };
        setRuntimeConfigSnapshot(cfg);
        await replaceSessionEntry(
          { storePath, sessionKey },
          { sessionId: "whatsapp-group", updatedAt: Date.now(), groupActivation: "mention" },
        );

        const runCommand = (body: string) =>
          getReplyFromConfig(
            {
              AccountId: "work",
              Body: body,
              CommandBody: body,
              CommandSource: "text",
              CommandAuthorized: true,
              ChatType: "group",
              From: group,
              To: group,
              Provider: "whatsapp",
              Surface: "whatsapp",
              SenderId: sender,
              SenderE164: sender.startsWith("+") ? sender : undefined,
              SessionKey: sessionKey,
              WasMentioned: true,
            },
            undefined,
            withFastReplyConfig(cfg),
          );

        const reply = await runCommand("/activation always");
        expect(
          loadSessionEntry({ storePath, sessionKey })?.groupActivation,
          JSON.stringify(reply),
        ).toBe(saved);
        expect(
          isConfiguredCommandOwner(cfg, {
            channel: "whatsapp",
            accountId: "work",
            senderId: sender,
          }),
        ).toBe(saved === "always");
        await runCommand("/send off");
        expect(loadSessionEntry({ storePath, sessionKey })?.sendPolicy).toBe(
          saved === "always" ? "deny" : undefined,
        );
      });
    });
  },
);
