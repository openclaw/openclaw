import type { CronPayload } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { toNumber } from "../format.ts";
import type { CronFormState } from "./types.ts";

registerCronEnglish();

export function parseCronTokenBudget(raw: string): number | "invalid" | undefined {
  const text = raw.trim();
  if (!text) {
    return undefined;
  }
  const value = /^[1-9]\d*$|^[1-9]\d{0,2}(,\d{3})+$/.test(text)
    ? Number(text.replaceAll(",", ""))
    : Number.NaN;
  return Number.isSafeInteger(value) ? value : "invalid";
}

export function buildCronPayload(
  form: CronFormState,
  source: CronPayload | null,
  isUpdate: boolean,
) {
  const toolsAllow = !isUpdate && source && "toolsAllow" in source ? source.toolsAllow : undefined;
  const restrictions = toolsAllow ? { toolsAllow: [...toolsAllow] } : {};
  if (!isUpdate && form.payloadKind === "script" && source?.kind === "script") {
    return {
      kind: source.kind,
      script: source.script,
      timeoutSeconds: source.timeoutSeconds,
      toolBudget: source.toolBudget,
      ...restrictions,
    };
  }
  if (form.payloadKind === "systemEvent") {
    const text = form.payloadText.trim();
    if (!text) {
      throw new Error(t("cron.errors.systemEventTextRequired"));
    }
    return { kind: "systemEvent" as const, text, ...restrictions };
  }
  if (form.payloadKind !== "agentTurn") {
    throw new Error(`Cron ${form.payloadKind} payloads are read-only in Control UI.`);
  }
  const message = form.payloadText.trim();
  if (!message) {
    throw new Error(t("cron.errors.agentMessageRequiredShort"));
  }
  const original = source?.kind === "agentTurn" ? source : undefined;
  const cloned = isUpdate ? undefined : original;
  const model =
    form.payloadModel.trim() || (isUpdate && original?.model !== undefined ? null : undefined);
  const thinking =
    form.payloadThinking.trim() ||
    (isUpdate && original?.thinking !== undefined ? null : undefined);
  const timeoutRaw = form.timeoutSeconds.trim();
  const timeoutSeconds = toNumber(timeoutRaw, Number.NaN);
  const tokenBudget =
    form.sessionTarget === "isolated" ? parseCronTokenBudget(form.tokenBudget) : undefined;
  const lightContext =
    form.payloadLightContext || original?.lightContext !== undefined
      ? form.payloadLightContext
      : undefined;
  return {
    kind: "agentTurn" as const,
    message,
    ...(model !== undefined ? { model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(timeoutRaw && Number.isFinite(timeoutSeconds) && timeoutSeconds >= 0
      ? { timeoutSeconds }
      : isUpdate && original?.timeoutSeconds !== undefined
        ? { timeoutSeconds: null }
        : {}),
    ...(typeof tokenBudget === "number"
      ? { tokenBudget }
      : isUpdate && original?.tokenBudget !== undefined
        ? { tokenBudget: null }
        : {}),
    ...(lightContext !== undefined ? { lightContext } : {}),
    ...(form.payloadSkipIfScratchEmpty || original?.skipIfScratchEmpty !== undefined
      ? { skipIfScratchEmpty: form.payloadSkipIfScratchEmpty }
      : {}),
    ...restrictions,
    ...(cloned?.fallbacks ? { fallbacks: [...cloned.fallbacks] } : {}),
    ...(cloned?.allowUnsafeExternalContent !== undefined
      ? { allowUnsafeExternalContent: cloned.allowUnsafeExternalContent }
      : {}),
    ...(form.payloadIncludeReasoning || original?.includeReasoning !== undefined
      ? { includeReasoning: form.payloadIncludeReasoning }
      : {}),
  };
}
