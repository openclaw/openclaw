import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readModelFallbackNotice } from "./model-fallback-notice.js";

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
  /** Prompt tokens of the last reply before the view, when it reported them. */
  promptTokensBefore?: number;
};

export function readContextHandoffFact(message: unknown): ContextHandoffFact | undefined {
  const record = asOptionalRecord(message);
  if (
    record?.role !== "assistant" ||
    typeof record.provider !== "string" ||
    typeof record.model !== "string"
  ) {
    return undefined;
  }
  const handoff = asOptionalRecord(record["__openclaw"])?.contextHandoff;
  if (!handoff) {
    return undefined;
  }
  return readContextHandoff(
    handoff,
    readModelFallbackNotice(record)?.toModel ?? `${record.provider}/${record.model}`,
  );
}

/** A handoff record sent to `route`, from a saved reply or the run's live `model` event. */
export function readContextHandoff(value: unknown, route: string): ContextHandoffFact | undefined {
  const fact = asOptionalRecord(value);
  const { omitted, promptTokensBefore } = fact ?? {};
  if (typeof omitted !== "number" || !Number.isSafeInteger(omitted) || omitted < 0) {
    return undefined;
  }
  return {
    ...(typeof fact?.previousModel === "string" ? { previousModel: fact.previousModel } : {}),
    omitted,
    route,
    ...(fact?.idle === true ? { idle: true as const } : {}),
    ...(typeof promptTokensBefore === "number" && { promptTokensBefore }),
  };
}
