import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTraceOptions } from "./service-trace-options.js";

afterEach(() => vi.unstubAllEnvs());

describe("resolveTraceOptions root sampling", () => {
  it.each([
    [0, undefined, true],
    [0.25, "always_off", false],
    [undefined, "always_off", true],
    [undefined, "parentbased_always_off", true],
    [undefined, "parentbased_traceidratio", false],
    [undefined, "traceidratio:0", true],
    [undefined, undefined, false],
  ])("sampleRate %s with OTEL_TRACES_SAMPLER=%s is %s", (sampleRate, sampler, off) => {
    const [name, ratio] = sampler?.split(":") ?? [];
    if (name) {
      vi.stubEnv("OTEL_TRACES_SAMPLER", name);
    }
    if (ratio) {
      vi.stubEnv("OTEL_TRACES_SAMPLER_ARG", ratio);
    }
    expect(resolveTraceOptions(sampleRate).rootRatio === 0).toBe(off);
  });
});
