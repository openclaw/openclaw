import { MarkdownConfigSchema } from "openclaw/plugin-sdk/channel-config-schema";
import { z } from "zod";

export const TwitchRoleSchema = z.enum(["moderator", "owner", "vip", "subscriber", "all"]);

const TwitchAccountShape = {
  username: z.string(),
  accessToken: z.string(),
  clientId: z.string().optional(),
  channel: z.string().min(1),
  enabled: z.boolean().optional(),
  configWrites: z.boolean().optional(),
  allowFrom: z.array(z.string()).optional(),
  allowedRoles: z.array(TwitchRoleSchema).optional(),
  requireMention: z.boolean().optional(),
  responsePrefix: z.string().optional(),
  clientSecret: z.string().optional(),
  refreshToken: z.string().optional(),
  expiresIn: z.number().nullable().optional(),
  obtainmentTimestamp: z.number().optional(),
};

export const TwitchAccountSchema = z.object(TwitchAccountShape);

const TwitchConfigBaseShape = {
  name: z.string().optional(),
  enabled: z.boolean().optional(),
  configWrites: z.boolean().optional(),
  markdown: MarkdownConfigSchema.optional(),
  defaultAccount: z.string().optional(),
  historyLimit: z.number().int().min(0).optional(),
  responsePrefix: z.string().optional(),
};

const SimplifiedSchema = z.object({
  ...TwitchConfigBaseShape,
  ...TwitchAccountShape,
});

const MultiAccountSchema = z
  .object({
    ...TwitchConfigBaseShape,
    accounts: z.record(z.string(), TwitchAccountSchema),
  })
  .refine((val) => Object.keys(val.accounts).length > 0, {
    message: "accounts must contain at least one entry",
  });

export const TwitchConfigSchema = z.union([SimplifiedSchema, MultiAccountSchema]);
