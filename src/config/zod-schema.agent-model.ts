import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { z } from "zod";
import { ALL_THINKING_LEVELS } from "../auto-reply/thinking.shared.js";

/** Decision providers require an explicit model; an empty value disables the role. */
export const DecisionModelSchema = z
  .string()
  .trim()
  .max(512)
  .refine(
    (value) => value === "" || parseProviderModelRef(value) !== null,
    "Expected provider/model, or an empty string to disable decision models.",
  );

/** Reasoning level accepted by one model-chain entry (mirrors agents.<id>.thinkingDefault). */
export const AgentModelThinkingSchema = z.enum(ALL_THINKING_LEVELS);

/**
 * One ordered model-chain entry: a bare provider/model ref, or the object form
 * `{ model, thinking? }`. The ref may carry a trailing `@provider:profile`
 * auth-profile suffix; the optional `thinking` adds a per-entry reasoning level
 * without changing the ref or the entry's position in the chain.
 */
export const AgentModelEntrySchema = z.union([
  z.string(),
  z.strictObject({
    /** Provider/model ref, optionally with a trailing `@provider:profile` suffix. */
    model: z.string(),
    /** Reasoning level for this entry; omitted inherits the agent/default level. */
    thinking: AgentModelThinkingSchema.optional(),
  }),
]);

/** Schema for agent model config accepting a string or fallback object. */
export const AgentModelSchema = z.union([
  z.string(),
  z.strictObject({
    /** Primary model (provider/model), optionally with an `@provider:profile` suffix. */
    primary: z.string().optional(),
    /** Reasoning level for the primary entry; omitted inherits the agent/default level. */
    primaryThinking: AgentModelThinkingSchema.optional(),
    /** Per-agent model fallbacks in order; each is a ref string or `{ model, thinking? }`. */
    fallbacks: z.array(AgentModelEntrySchema).optional(),
  }),
]);

export const AgentToolModelSchema = z.union([
  z.string(),
  z.strictObject({
    primary: z.string().optional(),
    /** Per-tool model fallbacks (provider/model). */
    fallbacks: z.array(z.string()).optional(),
    /** Optional provider request timeout in milliseconds for capabilities that support it. */
    timeoutMs: z.number().int().positive().optional(),
  }),
]);
