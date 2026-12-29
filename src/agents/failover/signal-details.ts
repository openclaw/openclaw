import { projectDiagnosticValue } from "@openclaw/ai/diagnostics";
import {
  captureApiRejection,
  extractProviderFailureDetails,
  stripRetryTiming,
  PROVIDER_TRUNCATION_SUFFIX,
  readProviderFailure,
  REJECTED_LABEL,
  withoutRejectedInput,
} from "../../../packages/ai/src/utils/provider-failure.js";
import type { FailoverSignal } from "./signal.js";

function cleanDetail(raw: string, rejected?: readonly string[]) {
  let detail = raw;
  if (rejected?.length && detail.endsWith(PROVIDER_TRUNCATION_SUFFIX)) {
    for (const text of rejected) {
      detail = detail.replaceAll(JSON.stringify(text).slice(1, -1), "(omitted)");
    }
    const start = detail.search(REJECTED_LABEL);
    if (start >= 0) {
      const prefix = detail.slice(start, -PROVIDER_TRUNCATION_SUFFIX.length);
      if (
        rejected.some(
          (text) => text.startsWith(prefix) || JSON.stringify(text).startsWith(prefix, 1),
        )
      ) {
        return withoutRejectedInput(detail.slice(0, start));
      }
    }
  }
  return withoutRejectedInput(detail);
}

export function classificationMessage(
  source: object,
  raw?: string,
  body?: string,
  previews?: string[],
) {
  if (!raw) {
    return { message: raw };
  }
  const saved = readProviderFailure(source, raw);
  const selected = (
    saved ??
    (body?.includes('"param"') && REJECTED_LABEL.test(raw)
      ? captureApiRejection(raw, body)
      : undefined)
  )?.rejection;
  const clipped = stripRetryTiming(raw).endsWith(PROVIDER_TRUNCATION_SUFFIX);
  const rejected = previews ?? (clipped ? [] : undefined);
  if (rejected && selected?.message && selected.message !== raw) {
    withoutRejectedInput(selected.message, { rejected, param: selected.param });
  }
  const message = withoutRejectedInput(raw, { rejected, selected });
  if (!clipped || !rejected?.length) {
    return { message, selected };
  }
  const preview = stripRetryTiming(message);
  return { message: cleanDetail(preview, rejected) + message.slice(preview.length), selected };
}

export function promptRetryMessage(raw: string, error: unknown) {
  if (!REJECTED_LABEL.test(raw)) {
    return raw;
  }
  const { rejection } = captureApiRejection(raw, projectDiagnosticValue(error));
  return withoutRejectedInput(raw, { selected: rejection });
}

export function classificationSignal(input: FailoverSignal) {
  const sourceDetails = input.retryDetails ?? input.details;
  const previews: string[] | undefined = sourceDetails?.some((text) =>
    text.endsWith(PROVIDER_TRUNCATION_SUFFIX),
  )
    ? []
    : undefined;
  const { message, selected } = classificationMessage(
    input,
    input.message,
    sourceDetails?.[0],
    previews,
  );
  const details = sourceDetails?.map((text) =>
    text === selected?.message && selected.param
      ? withoutRejectedInput(text, { param: selected.param })
      : cleanDetail(text, previews),
  );
  const rejectedInput =
    message !== input.message ||
    details?.length !== input.details?.length ||
    Boolean(details?.some((text, index) => text !== input.details?.[index]));
  return { signal: rejectedInput ? { ...input, message, details } : input, rejectedInput };
}

export function extractFailoverClassificationDetails(
  ...values: unknown[]
): Pick<FailoverSignal, "details" | "retryDetails"> {
  return {
    details: extractProviderFailureDetails(values, "hook"),
    retryDetails: extractFailoverSignalDetails(...values),
  };
}

export function extractFailoverSignalDetails(...values: unknown[]): string[] | undefined {
  return extractProviderFailureDetails(values, "signal");
}
