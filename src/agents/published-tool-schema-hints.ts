import { getPublishedRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import {
  compactCompleteToolInputHint,
  compactToolInputHint,
  compactToolOutputHint,
} from "./tool-schema-hints.js";

export function readToolInputHint(schema: unknown): string {
  const hints = getPublishedRuntimeToolInputSchema(schema)?.compactHints;
  return hints ? (hints.input ??= compactToolInputHint(schema)) : compactToolInputHint(schema);
}

export function readCompleteToolInputHint(schema: unknown): string | undefined {
  const hints = getPublishedRuntimeToolInputSchema(schema)?.compactHints;
  if (!hints) {
    return compactCompleteToolInputHint(schema);
  }
  if (hints.completeInput === undefined) {
    hints.completeInput = compactCompleteToolInputHint(schema) ?? null;
  }
  return hints.completeInput ?? undefined;
}

export function readToolOutputHint(schema: unknown): string | undefined {
  if (schema === undefined) {
    return undefined;
  }
  const hints = getPublishedRuntimeToolInputSchema(schema)?.compactHints;
  if (!hints) {
    return compactToolOutputHint(schema);
  }
  if (hints.output === undefined) {
    hints.output = compactToolOutputHint(schema) ?? null;
  }
  return hints.output ?? undefined;
}
