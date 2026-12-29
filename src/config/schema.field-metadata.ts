import type { z } from "zod";
import { walkConfigSchema } from "./schema.walk.js";
import { configUiMetadata } from "./zod-schema.sensitive.js";

export function projectConfigFieldMetadata(schema: z.ZodType, path: string) {
  const labels: Record<string, string> = {};
  const help: Record<string, string> = {};
  walkConfigSchema(schema, path, (fieldSchema, fieldPath) => {
    const metadata = configUiMetadata.get(fieldSchema);
    if (typeof metadata?.label === "string") {
      labels[fieldPath] ??= metadata.label;
    }
    if (typeof metadata?.help === "string") {
      help[fieldPath] ??= metadata.help;
    }
  });
  return { labels, help };
}
