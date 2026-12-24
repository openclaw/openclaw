import type { z } from "zod";
import type { SmsProvider } from "./account-config.js";
import type { SmsAccountConfigSchema, SmsConfigSchema } from "./config-schema.js";

type SmsAccountSchemaInput = z.input<typeof SmsAccountConfigSchema>;
export type SmsAccountConfig = Omit<SmsAccountSchemaInput, "allowFrom"> & {
  allowFrom?: string | Array<string | number>;
};

export type SmsChannelConfig = Omit<z.input<typeof SmsConfigSchema>, "accounts" | "allowFrom"> &
  SmsAccountConfig & {
    accounts?: Record<string, SmsAccountConfig | undefined>;
    defaultAccount?: string;
  };

export interface ResolvedSmsAccount {
  accountId: string;
  enabled: boolean;
  provider: SmsProvider;
  accountSid: string;
  authToken: string;
  signalwireSpaceUrl?: string;
  webhookSigningKey?: string;
  fromNumber: string;
  messagingServiceSid: string;
  defaultTo: string;
  webhookPath: string;
  publicWebhookUrl: string;
  dangerouslyDisableSignatureValidation: boolean;
  dmPolicy: "pairing" | "open" | "allowlist" | "disabled";
  allowFrom: string[];
  textChunkLimit: number;
  mediaMaxBytes?: number;
}

export interface SmsInboundMessage {
  messageSid: string;
  accountSid: string;
  messagingServiceSid?: string;
  from: string;
  to: string;
  body: string;
  media: SmsInboundMedia[];
  unavailableMediaCount?: number;
}

type SmsInboundMedia = {
  url: string;
  contentType?: string;
};

export type SmsSendResult = {
  sid: string;
  to: string;
  from?: string;
  status?: string;
};
