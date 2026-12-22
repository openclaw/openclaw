import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { z } from "zod";

export const RetrievalModelSchema = z.strictObject({
  enabled: z.boolean(),
  mode: z.enum(["embedding", "generation"]),
  model: z
    .string()
    .trim()
    .max(512)
    .refine((value) => {
      const ref = parseProviderModelRef(value);
      return (
        ref &&
        /^[a-z0-9][a-z0-9._-]*$/i.test(ref.provider) &&
        !/^(auto|none)$/i.test(ref.provider) &&
        !/\s/.test(value)
      );
    }, "Expected an explicit provider/model for catalog retrieval."),
  timeoutMs: z.number().int().min(50).max(10_000).optional(),
});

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
