import {
  AllowFromListSchema,
  DmPolicySchema,
  MarkdownConfigSchema,
} from "openclaw/plugin-sdk/channel-config-schema";
import { buildSecretInputSchema } from "openclaw/plugin-sdk/secret-input";
import { z } from "zod";

const safeUrlSchema = z
  .string()
  .url()
  .refine((url) => URL.parse(url)?.protocol === "https:", {
    message: "URL must use https:// protocol",
  });

export const NostrProfileSchema = z.object({
  name: z.string().max(256).optional(),

  displayName: z.string().max(256).optional(),

  about: z.string().max(2000).optional(),

  picture: safeUrlSchema.optional(),

  banner: safeUrlSchema.optional(),

  website: safeUrlSchema.optional(),

  nip05: z.string().optional(),

  lud16: z.string().optional(),
});

export type NostrProfile = z.infer<typeof NostrProfileSchema>;

export const NostrConfigSchema = z.object({
  name: z.string().optional(),

  defaultAccount: z.string().optional(),

  enabled: z.boolean().optional(),
  configWrites: z.boolean().optional(),

  markdown: MarkdownConfigSchema,

  privateKey: buildSecretInputSchema().optional(),

  relays: z.array(z.string()).optional(),

  dmPolicy: DmPolicySchema.optional(),

  allowFrom: AllowFromListSchema,

  profile: NostrProfileSchema.optional(),
});
