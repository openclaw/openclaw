import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

/**
 * The switch view a reply's request was served instead of the whole history, as the selector
 * records it on that request's replies (`__openclaw.contextHandoff`). Counts only, never content.
 */
export type ContextHandoffFact = {
  /** `provider/model` that answered before the view. */
  previousModel?: string;
  /** History messages the view left out. */
  omitted: number;
  /** `provider/model` of the reply that records it. */
  route: string;
  /** The same model returned after its prompt cache expired, instead of a switch. */
  idle?: true;
};

export function readContextHandoffFact(message: unknown): ContextHandoffFact | undefined {
  const record = asOptionalRecord(message);
  const fact = asOptionalRecord(asOptionalRecord(record?.["__openclaw"])?.contextHandoff);
  const omitted = fact?.omitted;
  if (
    record?.role !== "assistant" ||
    typeof record.provider !== "string" ||
    typeof record.model !== "string" ||
    typeof omitted !== "number" ||
    !Number.isSafeInteger(omitted) ||
    omitted < 0
  ) {
    return undefined;
  }
  return {
    ...(typeof fact?.previousModel === "string" ? { previousModel: fact.previousModel } : {}),
    omitted,
    route: `${record.provider}/${record.model}`,
    ...(fact?.idle === true ? { idle: true as const } : {}),
  };
}
