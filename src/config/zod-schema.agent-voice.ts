import { z } from "zod";

/**
 * Voice pass: a second model shapes the finished answer in the agent's own
 * wording while the primary model keeps doing the work (tools, facts, numbers).
 *
 * The pass is fail-open: every error, timeout or unusable reply leaves the
 * original answer untouched.
 */
export const AgentVoiceModeSchema = z.enum(["off", "voice"]);

export const AgentVoiceSchema = z.strictObject({
  mode: AgentVoiceModeSchema.optional(),
  model: z.string().trim().max(512).optional(),
  budgetMs: z.number().int().positive().max(120_000).optional(),
  maxRewriteChars: z.number().int().positive().max(20_000).optional(),
});

export type AgentVoiceConfig = z.infer<typeof AgentVoiceSchema>;
export type AgentVoiceMode = z.infer<typeof AgentVoiceModeSchema>;
