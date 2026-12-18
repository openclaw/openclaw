import { diag } from "@opentelemetry/api";
import { getNumberFromEnv, getStringFromEnv } from "@opentelemetry/core";
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  ParentBasedSampler,
  type Sampler,
  TraceIdRatioBasedSampler,
  type TracerProviderOptions,
} from "@opentelemetry/sdk-trace";

function resolveSampler(sampleRate: number | undefined): Sampler | undefined {
  if (sampleRate !== undefined) {
    return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(sampleRate) });
  }
  const name = getStringFromEnv("OTEL_TRACES_SAMPLER");
  switch (name) {
    case undefined:
    case "parentbased_always_on":
      return undefined;
    case "always_on":
      return new AlwaysOnSampler();
    case "always_off":
      return new AlwaysOffSampler();
    case "parentbased_always_off":
      return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case "traceidratio":
    case "parentbased_traceidratio": {
      const ratio = getNumberFromEnv("OTEL_TRACES_SAMPLER_ARG");
      const valid = ratio !== undefined && ratio >= 0 && ratio <= 1;
      if (!valid) {
        diag.error("OTEL_TRACES_SAMPLER_ARG must be a ratio between 0 and 1. Using 1.");
      }
      const root = new TraceIdRatioBasedSampler(valid ? ratio : 1);
      return name === "traceidratio" ? root : new ParentBasedSampler({ root });
    }
    default:
      diag.error("Invalid OTEL_TRACES_SAMPLER. Using parentbased_always_on.");
      return undefined;
  }
}

/** True when the effective sampler starts no traces of its own, so browser roots stay off too. */
export function rootSamplingOff(sampleRate: number | undefined): boolean {
  if (sampleRate !== undefined) {
    return sampleRate === 0;
  }
  const name = getStringFromEnv("OTEL_TRACES_SAMPLER");
  return (
    name === "always_off" ||
    name === "parentbased_always_off" ||
    ((name === "traceidratio" || name === "parentbased_traceidratio") &&
      getNumberFromEnv("OTEL_TRACES_SAMPLER_ARG") === 0)
  );
}

// The private tracer no longer reads process settings itself. Span-specific
// limits take precedence over the two shared attribute limits, including zero.
export function resolveTraceOptions(sampleRate?: number): TracerProviderOptions {
  return {
    sampler: resolveSampler(sampleRate),
    spanLimits: {
      attributeCountLimit:
        getNumberFromEnv("OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT") ??
        getNumberFromEnv("OTEL_ATTRIBUTE_COUNT_LIMIT"),
      attributeValueLengthLimit:
        getNumberFromEnv("OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT") ??
        getNumberFromEnv("OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT"),
      linkCountLimit: getNumberFromEnv("OTEL_SPAN_LINK_COUNT_LIMIT"),
      eventCountLimit: getNumberFromEnv("OTEL_SPAN_EVENT_COUNT_LIMIT"),
      attributePerEventCountLimit: getNumberFromEnv("OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT"),
      attributePerLinkCountLimit: getNumberFromEnv("OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT"),
    },
  };
}
