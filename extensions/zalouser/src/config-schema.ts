import {
  AllowFromListSchema,
  buildMultiAccountChannelSchema,
  DmPolicySchema,
  GroupPolicySchema,
  MarkdownConfigSchema,
  buildGroupEntrySchema,
} from "openclaw/plugin-sdk/channel-config-schema";
import { z } from "zod";

export const ZalouserGroupConfigSchema = buildGroupEntrySchema()
  .omit({ toolsBySender: true, skills: true, allowFrom: true, systemPrompt: true })
  .strip();

export const ZalouserAccountSchema = z.object({
  name: z.string().optional(),
  enabled: z.boolean().optional(),
  configWrites: z.boolean().optional(),
  mediaMaxMb: z.number().positive().optional(),
  markdown: MarkdownConfigSchema,
  profile: z.string().optional(),
  dangerouslyAllowNameMatching: z.boolean().optional(),
  dmPolicy: DmPolicySchema.optional(),
  allowFrom: AllowFromListSchema,
  historyLimit: z.number().int().min(0).optional(),
  groupAllowFrom: AllowFromListSchema,
  groupPolicy: GroupPolicySchema.optional(),
  groups: z.object({}).catchall(ZalouserGroupConfigSchema).optional(),
  messagePrefix: z.string().optional(),
  responsePrefix: z.string().optional(),
});

export const ZalouserConfigSchema = buildMultiAccountChannelSchema(
  ZalouserAccountSchema.extend({
    groupPolicy: GroupPolicySchema.optional().default("allowlist"),
  }),
  {
    accountSchema: ZalouserAccountSchema,
    accountsMode: "catchall",
  },
);
