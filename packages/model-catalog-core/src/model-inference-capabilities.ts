import { z } from "zod";
import { DecisionRouteCapabilitiesSchema } from "./decision-route-capabilities.js";

export const ModelInferenceCapabilitiesSchema = z.object({
  chat: z.boolean(),
  chatEvidence: z.literal("unlikely").optional(),
  audioInput: z.boolean().optional(),
  decision: DecisionRouteCapabilitiesSchema.optional(),
});

export type ModelInferenceCapabilities = z.infer<typeof ModelInferenceCapabilitiesSchema>;
export type ModelDecisionCapabilities = NonNullable<ModelInferenceCapabilities["decision"]>;
