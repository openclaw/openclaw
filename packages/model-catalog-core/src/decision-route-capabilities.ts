import { z } from "zod";
import { DecisionAnswerCapabilitiesSchema } from "./decision-answer-capabilities.js";

const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const questionType = z.enum(["boolean", "choice", "score", "sort", "tags", "box"]);
const questionTypes = z
  .array(questionType)
  .min(1)
  .max(6)
  .refine((values) => new Set(values).size === values.length);
const reasoningMode = z.enum(["auto", "off", "on"]);
const reasoning = z
  .object({
    modes: z
      .array(reasoningMode)
      .min(1)
      .max(3)
      .refine((values) => new Set(values).size === values.length),
    default: reasoningMode.optional(),
    questionTypes: questionTypes.optional(),
    metadata: z.boolean().optional(),
  })
  .refine((value) => value.default === undefined || value.modes.includes(value.default));
const billingSource = z.enum(["provider-docs", "provider-catalog", "configured"]);
const billing = z.discriminatedUnion("unit", [
  z.object({
    unit: z.literal("tokens"),
    source: billingSource,
    usdPerMillion: z
      .object({
        input: z.number().nonnegative().finite().optional(),
        output: z.number().nonnegative().finite().optional(),
      })
      .optional(),
  }),
  z.object({
    unit: z.enum(["decision-units", "requests"]),
    source: billingSource,
    usdPerMillion: z.never().optional(),
  }),
]);

export const DecisionRouteCapabilitiesSchema = DecisionAnswerCapabilitiesSchema.extend({
  protocol: z
    .string()
    .max(64)
    .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/),
  // Released v3 readers drop the whole decision route on an unknown input enum.
  // They ignore additive fields, so advertise new modalities as optional flags.
  input: z
    .array(z.enum(["text", "image"]))
    .min(1)
    .max(2)
    .refine((values) => new Set(values).size === values.length),
  mediaInput: z
    .object({
      audio: z.boolean().optional(),
      video: z.boolean().optional(),
      document: z.boolean().optional(),
    })
    .optional(),
  reasoning: reasoning.optional(),
  grounding: z
    .object({
      webSearch: z.boolean(),
      questionTypes: questionTypes.optional(),
    })
    .optional(),
  limits: z
    .object({
      maxQuestions: positiveInteger.optional(),
      maxRequestTokens: positiveInteger.optional(),
      maxStateAndQuestionTokens: positiveInteger.optional(),
      maxInputTokens: positiveInteger.optional(),
      inputTokenScope: z.enum(["encoded-question", "state-plus-each-criterion"]).optional(),
      image: z
        .object({
          maxBytes: positiveInteger,
          mimeTypes: z
            .array(z.enum(["image/png", "image/jpeg", "image/webp"]))
            .min(1)
            .max(3),
          remoteUrls: z.boolean(),
        })
        .optional(),
    })
    .optional(),
  billing: billing.optional(),
}).refine((value) => {
  const supported = (kind: z.infer<typeof questionType>) =>
    value.questions === undefined || value.questions[kind] !== undefined;
  return (
    (value.reasoning?.questionTypes?.every(supported) ?? true) &&
    (value.grounding?.questionTypes?.every(supported) ?? true) &&
    (value.limits?.image === undefined || value.input.includes("image"))
  );
});
