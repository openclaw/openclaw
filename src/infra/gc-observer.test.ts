import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it.skipIf(Boolean(process.versions.bun))(
  "labels Node's external-memory major GCs and retains the native heap samples",
  () => {
    const observerUrl = new URL("./gc-observer.ts", import.meta.url).href;
    const source = `
      import { PerformanceObserver, constants } from "node:perf_hooks";
      import { setImmediate } from "node:timers/promises";
      import { flushGcSamples, observeGcSamples } from ${JSON.stringify(observerUrl)};
      const samples = [];
      const stop = observeGcSamples((batch) => samples.push(...batch), {
        includeExternalMemoryReason: true,
      });
      const reasons = [];
      const observer = new PerformanceObserver((list) => {
        for (const { detail } of list.getEntries()) {
          if (detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR) {
            reasons.push(detail.flags & constants.NODE_PERFORMANCE_GC_FLAGS_ALL_EXTERNAL_MEMORY
              ? "all_external_memory"
              : "other");
          }
        }
      });
      observer.observe({ entryTypes: ["gc"] });
      globalThis.gc();
      flushGcSamples();
      const nativeSamples = [];
      const stopNative = observeGcSamples((batch) => nativeSamples.push(...batch));
      Buffer.allocUnsafeSlow(192 * 1024 * 1024);
      stopNative();
      const nativeMajors = nativeSamples.filter((sample) => sample.kind === "mark_sweep_compact").length;
      stop();
      await setImmediate();
      await setImmediate();
      observer.disconnect();
      console.log(JSON.stringify({ samples, reasons, nativeMajors }));
    `;
    const output = execFileSync(
      process.execPath,
      ["--expose-gc", "--max-old-space-size=256", "--input-type=module", "-e", source],
      { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" }, timeout: 10_000 },
    );
    const { samples, reasons, nativeMajors } = JSON.parse(output);
    const majorSamples = samples.filter(
      (sample: { kind: string }) => sample.kind === "mark_sweep_compact",
    );
    expect(reasons).toContain("all_external_memory");
    expect(reasons).toContain("other");
    expect(nativeMajors).toBeGreaterThan(0);
    expect(majorSamples.map((sample: { reason: string }) => sample.reason)).toEqual(reasons);
    expect(majorSamples).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "mark_sweep_compact",
          reason: "all_external_memory",
          heapUsedAfterMajorGcBytes: expect.any(Number),
        }),
      ]),
    );
  },
);
