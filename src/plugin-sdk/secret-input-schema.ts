import { z } from "zod";
import { SecretRefSchema } from "../config/zod-schema.secret-input.js";
import { sensitive } from "../config/zod-schema.sensitive.js";

export function buildSecretInputSchema() {
  return secretInputSchema;
}

export function registerSensitiveConfigSchema<TSchema extends z.ZodType>(schema: TSchema): TSchema {
  sensitive.add(schema);
  return schema;
}

const [envRef, fileRef, execRef, storeRef] = SecretRefSchema.options;
const secretInputSchema = z
  .union([z.string(), z.discriminatedUnion("source", [envRef, storeRef, fileRef, execRef])])
  .register(sensitive);
