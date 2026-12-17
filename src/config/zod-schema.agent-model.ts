import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { z } from "zod";

export const DecisionModelSchema = z
  .string()
  .trim()
  .max(512)
  .refine(
    (value) => value === "" || parseProviderModelRef(value) !== null,
    "Expected provider/model, or an empty string to disable decision models.",
  );

export const AgentModelSchema = z.union([
  z.string(),
  z.strictObject({
    primary: z.string().optional(),
    fallbacks: z.array(z.string()).optional(),
  }),
]);

export const AgentToolModelSchema = z.union([
  z.string(),
  z.strictObject({
    primary: z.string().optional(),
    fallbacks: z.array(z.string()).optional(),
    timeoutMs: z.number().int().positive().optional(),
  }),
]);
