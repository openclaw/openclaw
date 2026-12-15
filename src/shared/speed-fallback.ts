import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { formatInlineCodeSpan } from "./markdown-code.js";

export type RequestSpeed = "ultrafast" | "fast" | "standard";
export const SPEED_FALLBACK_CUSTOM_TYPE = "openclaw.speed-fallback";
export type SpeedFallback = {
  provider: string;
  model: string;
  requested: RequestSpeed;
  selected: RequestSpeed;
  reason: string;
};

export const REQUEST_SPEEDS: readonly RequestSpeed[] = Object.freeze<RequestSpeed[]>([
  "ultrafast",
  "fast",
  "standard",
]);

export function resolveRequestSpeed(
  requested: RequestSpeed,
  supported: readonly RequestSpeed[] | undefined,
  rejected: ReadonlySet<RequestSpeed> = new Set(),
): RequestSpeed {
  return (
    REQUEST_SPEEDS.slice(REQUEST_SPEEDS.indexOf(requested)).find(
      (speed) =>
        !rejected.has(speed) && (speed === "standard" || supported?.includes(speed) !== false),
    ) ?? "standard"
  );
}

export function resolveSupportedRequestSpeeds(params: {
  serviceTiers?: readonly string[];
  supportsFastMode?: boolean;
}): RequestSpeed[] | undefined {
  if (params.serviceTiers !== undefined) {
    return REQUEST_SPEEDS.filter(
      (speed) =>
        speed === "standard" ||
        params.serviceTiers?.includes(speed === "fast" ? "priority" : speed),
    );
  }
  return params.supportsFastMode === undefined
    ? undefined
    : params.supportsFastMode
      ? ["fast", "standard"]
      : ["standard"];
}

export function requestSpeedFromFastMode(mode: boolean | "ultrafast"): RequestSpeed {
  return mode === "ultrafast" ? "ultrafast" : mode ? "fast" : "standard";
}

export function fastModeFromRequestSpeed(speed: RequestSpeed): boolean | "ultrafast" {
  return speed === "ultrafast" ? "ultrafast" : speed === "fast";
}

export function resolveFastModeForServiceTiers(
  mode: boolean | "ultrafast" | undefined,
  serviceTiers: readonly string[],
): boolean | "ultrafast" | undefined {
  return mode === undefined
    ? undefined
    : fastModeFromRequestSpeed(
        resolveRequestSpeed(
          requestSpeedFromFastMode(mode),
          resolveSupportedRequestSpeeds({ serviceTiers }),
        ),
      );
}

export function isUnsupportedRequestSpeed(error: unknown, speed: RequestSpeed): boolean {
  if (speed === "standard") {
    return false;
  }
  const record = asOptionalRecord(error);
  if (record?.name === "AbortError" || record?.code === "ABORT_ERR") {
    return false;
  }
  const body =
    typeof record?.errorBody === "string" ? safeParseJsonRecord(record.errorBody) : undefined;
  const detail = asOptionalRecord(record?.error) ?? asOptionalRecord(body?.error) ?? body ?? record;
  const parameter = detail?.param ?? detail?.parameter;
  if (typeof parameter === "string" && !/^(?:service[_ -]?tier|speed)$/i.test(parameter)) {
    return false;
  }
  const code = detail?.errorCode ?? detail?.code ?? record?.errorCode ?? record?.code;
  if (
    typeof code === "string" &&
    /rate.?limit|quota|billing|credit|auth|permission|(?:invalid|expired|missing)[_ -]?(?:api.?key|token)/i.test(
      code,
    )
  ) {
    return false;
  }
  const message =
    error instanceof Error ? error.message : (record?.errorMessage ?? record?.message);
  const status =
    record?.status ??
    record?.statusCode ??
    (typeof message === "string"
      ? Number(message.match(/^\s*(\d{3})\b/)?.[1]) || undefined
      : undefined);
  if (status !== undefined && status !== 400 && status !== 403 && status !== 422) {
    return false;
  }
  if (typeof message !== "string") {
    return false;
  }
  return (
    ((typeof code === "string" &&
      /^(?:service_tier_not_allowed|unsupported_service_tier|unsupported_speed|speed_not_supported)$/i.test(
        code,
      )) ||
      (typeof parameter === "string" &&
        /\b(?:unsupported|not supported|not available|unavailable|not enabled|not allowed|not permitted|not entitled)\b/i.test(
          message,
        )) ||
      /(?:\b(?:service[_ -]?tier(?:\s+["'`]?\w+["'`]?)?|speed(?:\s+parameter)?|ultrafast|priority|fast mode)\b["'`]?(?:\s+(?:is|are))?\s+(?:unsupported|not supported|not available|unavailable|not enabled|not allowed|not permitted|not entitled)\b|\b(?:unsupported|does not support|not supported|not allowed|not entitled)\s+(?:(?:the|requested|selected)\s+)?["'`]?(?:service[_ -]?tier|speed|ultrafast|fast mode)\b)/i.test(
        message,
      )) &&
    !/\b(?:rate.?limit|quota|billing|balance|credit|timeout|timed out|overload|capacity|authentication|(?:invalid|expired|missing)[_ -]?(?:api.?key|token))\b/i.test(
      message,
    )
  );
}

export function formatSpeedFallbackNotice(fallback: SpeedFallback): string {
  const labels: Record<RequestSpeed, string> = {
    ultrafast: "Ultrafast",
    fast: "Fast",
    standard: "Standard",
  };
  const unavailable = REQUEST_SPEEDS.slice(
    REQUEST_SPEEDS.indexOf(fallback.requested),
    REQUEST_SPEEDS.indexOf(fallback.selected),
  ).map((speed) => labels[speed]);
  const model = Array.from(fallback.model)
    .slice(0, 256)
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 || (code >= 127 && code <= 159) ? " " : character;
    })
    .join("");
  const modelLabel = /^[\w./:+-]+$/u.test(model) ? model : formatInlineCodeSpan(model);
  return `${unavailable.join(" and ")} ${unavailable.length === 1 ? "isn't" : "aren't"} available for ${modelLabel}; using ${labels[fallback.selected]}.`;
}

export async function runWithSpeedFallback<T>(params: {
  requested: RequestSpeed;
  supported?: readonly RequestSpeed[];
  provider: string;
  model: string;
  signal?: AbortSignal;
  run: (speed: RequestSpeed) => Promise<T>;
  isRejection?: (error: unknown, speed: RequestSpeed) => boolean;
  onFallback?: (fallback: SpeedFallback) => void | Promise<void>;
}): Promise<T> {
  const rejected = new Set<RequestSpeed>();
  let selected = resolveRequestSpeed(params.requested, params.supported);
  let reason = "The selected model and route do not advertise the requested speed.";
  const notify = async () => {
    if (selected !== params.requested) {
      await params.onFallback?.({
        provider: params.provider,
        model: params.model,
        requested: params.requested,
        selected,
        reason,
      });
    }
  };
  while (true) {
    params.signal?.throwIfAborted();
    let result: T;
    try {
      result = await params.run(selected);
    } catch (error) {
      if (
        selected === "standard" ||
        params.signal?.aborted ||
        !(params.isRejection ?? isUnsupportedRequestSpeed)(error, selected)
      ) {
        await notify();
        throw error;
      }
      rejected.add(selected);
      selected = resolveRequestSpeed(selected, params.supported, rejected);
      reason = "The provider rejected the requested speed as unsupported or unavailable.";
      continue;
    }
    await notify();
    return result;
  }
}
