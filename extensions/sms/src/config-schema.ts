import {
  AllowFromListSchema,
  buildChannelConfigSchema,
  buildMultiAccountChannelSchema,
  DmPolicySchema,
  requireOpenAllowFrom,
} from "openclaw/plugin-sdk/channel-config-schema";
import { requireChannelOpenAllowFrom } from "openclaw/plugin-sdk/extension-shared";
import { buildSecretInputSchema } from "openclaw/plugin-sdk/secret-input";
import { z } from "zod";
import {
  getSmsProviderConfigIssues,
  mergeSmsAccountConfig,
  SMS_PROVIDERS,
} from "./account-config.js";
import type { SmsAccountConfig } from "./types.js";

const SecretInputSchema = buildSecretInputSchema();

export const SmsAccountConfigSchema = z
  .object({
    name: z.string().optional(),
    enabled: z.boolean().optional(),
    configWrites: z.boolean().optional(),
    mediaMaxMb: z.number().positive().optional(),
    provider: z.enum(SMS_PROVIDERS).optional(),
    accountSid: z.string().optional(),
    authToken: SecretInputSchema.optional(),
    signalwireSpaceUrl: z.string().optional(),
    webhookSigningKey: SecretInputSchema.optional(),
    fromNumber: z.string().optional(),
    messagingServiceSid: z.string().optional(),
    defaultTo: z.string().optional(),
    webhookPath: z.string().optional(),
    publicWebhookUrl: z.string().optional(),
    dangerouslyDisableSignatureValidation: z.boolean().optional(),
    dmPolicy: DmPolicySchema.optional().default("pairing"),
    allowFrom: AllowFromListSchema,
    textChunkLimit: z.number().int().positive().optional(),
  })
  .strict();

export const SmsConfigSchema = buildMultiAccountChannelSchema(SmsAccountConfigSchema, {
  optionalAccount: true,
  refine: (value, ctx) => {
    requireChannelOpenAllowFrom({
      channel: "sms",
      policy: value.dmPolicy,
      allowFrom: value.allowFrom,
      ctx,
      requireOpenAllowFrom,
    });
  },
}).superRefine((channel, ctx) => {
  function check(account: SmsAccountConfig, path: string[]) {
    for (const { field, message } of getSmsProviderConfigIssues(
      account,
      account.provider ?? "twilio",
    )) {
      ctx.addIssue({ code: "custom", path: [...path, field], message });
    }
  }
  check(channel, []);
  for (const [id, entry] of Object.entries(channel.accounts ?? {})) {
    if (entry) {
      check(mergeSmsAccountConfig(channel, entry), ["accounts", id]);
    }
  }
});

export const SmsChannelConfigSchema = buildChannelConfigSchema(SmsConfigSchema, {
  uiHints: {
    "": {
      label: "SMS",
      help: "Configure SMS accounts and their webhooks.",
    },
    provider: {
      label: "SMS provider",
      help: "Choose Twilio (default) or SignalWire. SignalWire sends and receives text messages; attachments and delivery-status history aren't available yet.",
    },
    accountSid: {
      label: "SMS account ID",
      help: "Twilio Account SID or SignalWire Project ID.",
    },
    authToken: {
      label: "SMS API token",
      help: "Use a Twilio Auth Token or a SignalWire API token with Messaging scope. Twilio also uses this token to verify webhooks.",
    },
    signalwireSpaceUrl: {
      label: "SignalWire Space hostname",
      help: "Enter the hostname only, such as my-space.signalwire.com.",
    },
    webhookSigningKey: {
      label: "SignalWire Signing Key",
      help: "Use the project's Signing Key, not its API token. A SecretRef keeps the value out of your config.",
      sensitive: true,
    },
    fromNumber: {
      label: "SMS From Number",
      help: "Use an SMS-capable phone number in E.164 format. Twilio attachments also require MMS capability.",
      presentation: "phone-number",
    },
    messagingServiceSid: {
      label: "Twilio Messaging Service SID",
      help: "Twilio Messaging Service SID to use instead of a dedicated fromNumber.",
    },
    defaultTo: {
      label: "SMS Default To Number",
      help: "Optional default outbound phone number used when a send flow omits an explicit SMS target.",
      presentation: "phone-number",
    },
    publicWebhookUrl: {
      label: "SMS Public Webhook URL",
      help: "Use the exact public URL configured with your provider. SignalWire requires HTTPS without a fragment. Twilio attachments also require HTTPS.",
    },
    webhookPath: {
      label: "SMS Webhook Path",
      help: "Gateway HTTP path for incoming SMS webhooks. Use a distinct path per account.",
    },
    dmPolicy: {
      label: "SMS DM Policy",
      help: 'Direct SMS access control ("pairing" recommended). "open" requires channels.sms.allowFrom=["*"].',
    },
    allowFrom: {
      label: "SMS Allow From",
      help: "Allowed sender phone numbers in E.164 format, or * when dmPolicy is open.",
      presentation: "phone-number",
    },
    "accounts.*.fromNumber": { presentation: "phone-number" },
    "accounts.*.defaultTo": { presentation: "phone-number" },
    "accounts.*.allowFrom.*": { presentation: "phone-number" },
    "accounts.*.webhookSigningKey": { sensitive: true },
    textChunkLimit: {
      label: "SMS Text Chunk Limit",
      help: "Maximum characters per outbound SMS chunk before OpenClaw splits long replies.",
    },
  },
});
