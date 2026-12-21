import { buildChannelConfigSchema } from "openclaw/plugin-sdk/channel-config-schema";
import { z } from "zod";

export const SYNOLOGY_CHAT_ALLOWLIST_GUIDANCE =
  'Synology Chat does not support pairing. Use dmPolicy="allowlist" and add numeric Synology user IDs to allowedUserIds.';

const dmPolicy = z
  .enum(["allowlist", "open", "disabled"], { error: SYNOLOGY_CHAT_ALLOWLIST_GUIDANCE })
  .optional();

const joinIntroHelp =
  "Synology Chat does not support joinIntro. Run openclaw doctor --fix to remove saved values.";
const joinIntro = z.never({ error: joinIntroHelp }).optional();

export const SynologyChatChannelConfigSchema = buildChannelConfigSchema(
  z
    .object({
      dmPolicy,
      joinIntro,
      accounts: z.record(z.string(), z.object({ dmPolicy, joinIntro }).passthrough()).optional(),
      webhookUrl: z.string().optional(),
      dangerouslyAllowNameMatching: z.boolean().optional(),
      dangerouslyAllowInheritedWebhookPath: z.boolean().optional(),
    })
    .passthrough(),
  {
    uiHints: {
      dmPolicy: { help: SYNOLOGY_CHAT_ALLOWLIST_GUIDANCE },
      "accounts.*.dmPolicy": { help: SYNOLOGY_CHAT_ALLOWLIST_GUIDANCE },
      joinIntro: { help: joinIntroHelp },
      "accounts.*.joinIntro": { help: joinIntroHelp },
      incomingUrl: { sensitive: true },
      "accounts.*.incomingUrl": { sensitive: true },
      webhookUrl: { sensitive: true },
      "accounts.*.webhookUrl": { sensitive: true },
    },
  },
);
