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

/** The effective sampler plus the ratio it applies to new root traces. */
function resolveSampler(sampleRate: number | undefined): {
  sampler?: Sampler;
  rootRatio: number;
} {
  if (sampleRate !== undefined) {
    return {
      sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(sampleRate) }),
      rootRatio: sampleRate,
    };
  }
  const name = getStringFromEnv("OTEL_TRACES_SAMPLER");
  switch (name) {
    case undefined:
    case "parentbased_always_on":
      return { rootRatio: 1 };
    case "always_on":
      return { sampler: new AlwaysOnSampler(), rootRatio: 1 };
    case "always_off":
      return { sampler: new AlwaysOffSampler(), rootRatio: 0 };
    case "parentbased_always_off":
      return { sampler: new ParentBasedSampler({ root: new AlwaysOffSampler() }), rootRatio: 0 };
    case "traceidratio":
    case "parentbased_traceidratio": {
      const ratio = getNumberFromEnv("OTEL_TRACES_SAMPLER_ARG");
      const valid = ratio !== undefined && ratio >= 0 && ratio <= 1;
      if (!valid) {
        diag.error("OTEL_TRACES_SAMPLER_ARG must be a ratio between 0 and 1. Using 1.");
      }
      const rootRatio = valid ? ratio : 1;
      const root = new TraceIdRatioBasedSampler(rootRatio);
      return {
        sampler: name === "traceidratio" ? root : new ParentBasedSampler({ root }),
        rootRatio,
      };
    }
    default:
      diag.error("Invalid OTEL_TRACES_SAMPLER. Using parentbased_always_on.");
      return { rootRatio: 1 };
  }
}

// The private tracer no longer reads process settings itself. Span-specific
// limits take precedence over the two shared attribute limits, including zero.
// rootRatio 0 means the sampler starts no traces of its own, so browser roots stay off too.
export function resolveTraceOptions(
  sampleRate?: number,
): TracerProviderOptions & { rootRatio: number } {
  const { sampler, rootRatio } = resolveSampler(sampleRate);
  return {
    sampler,
    rootRatio,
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
