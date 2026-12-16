import { describe, expect, it } from "vitest";
import {
  buildPrometheusMetricCatalog,
  collectPrometheusMetricObservations,
  readPrometheusFamilyLimits,
  renderPrometheusMetricCatalog,
  renderPrometheusMetricCatalogPage,
  replaceGeneratedBlock,
} from "../../scripts/generate-prometheus-metric-catalog.mts";

const serviceSource = `
const HELP = "Constant help.";
const MEMORY_METRICS = [
  ["heapUsed", "openclaw_fixture_heap_bytes", "heap usage"],
  ["external", "openclaw_fixture_external_bytes", "external memory"],
] as const;
export function record(store: Store, labels: Labels, fresh: boolean) {
  store.counter("openclaw_fixture_requests_total", "Requests received.", labels);
  store.histogram("openclaw_fixture_duration_seconds", HELP, labels, 1);
  const recordFrame = fresh ? store.counterValue : store.counter;
  recordFrame("openclaw_fixture_frames_total", "Frames by bound.", labels, 1);
  for (const [field, name, description] of MEMORY_METRICS) {
    store.gauge(name, \`Latest \${description} by script.\`, { script: field }, 1);
  }
}
`;

const storeSource = `
const DROPPED_NAME = "openclaw_fixture_dropped_total";
export function render(header: Header) {
  for (const [type, map] of [["counter", counters], ["gauge", gauges]]) {
    if (type === "counter" && map.size > 0) {
      header(DROPPED_NAME, type, "Dropped observations.");
    }
  }
}
`;

const budgetSource = `
export const PROMETHEUS_FAMILY_LIMITS = {
  openclaw_fixture_requests_total: 256,
  openclaw_fixture_duration_seconds: 128,
} as const;
`;

describe("Prometheus metric catalog generator", () => {
  it("resolves names, types, and help text from recorder calls", async () => {
    const { observations, mentioned } = await collectPrometheusMetricObservations([
      { name: "service.ts", text: serviceSource },
      { name: "store.ts", text: storeSource },
    ]);
    const familyLimits = await readPrometheusFamilyLimits({
      name: "prometheus-family-budget.ts",
      text: budgetSource,
    });

    expect(buildPrometheusMetricCatalog({ observations, mentioned, familyLimits })).toEqual([
      {
        name: "openclaw_fixture_dropped_total",
        type: "counter",
        help: "Dropped observations.",
        familyLimit: undefined,
      },
      {
        name: "openclaw_fixture_duration_seconds",
        type: "histogram",
        help: "Constant help.",
        familyLimit: 128,
      },
      {
        name: "openclaw_fixture_external_bytes",
        type: "gauge",
        help: "Latest external memory by script.",
        familyLimit: undefined,
      },
      {
        name: "openclaw_fixture_frames_total",
        type: "counter",
        help: "Frames by bound.",
        familyLimit: undefined,
      },
      {
        name: "openclaw_fixture_heap_bytes",
        type: "gauge",
        help: "Latest heap usage by script.",
        familyLimit: undefined,
      },
      {
        name: "openclaw_fixture_requests_total",
        type: "counter",
        help: "Requests received.",
        familyLimit: 256,
      },
    ]);
  });

  it("rejects a budgeted family without a static recorder call", async () => {
    const { observations, mentioned } = await collectPrometheusMetricObservations([
      { name: "service.ts", text: serviceSource },
    ]);

    expect(() =>
      buildPrometheusMetricCatalog({
        observations,
        mentioned,
        familyLimits: { openclaw_fixture_missing_total: 128 },
      }),
    ).toThrow("openclaw_fixture_missing_total: no recorder call");
  });

  it("replaces only the generated block", () => {
    const block = renderPrometheusMetricCatalog([
      { name: "openclaw_fixture_total", type: "counter", help: "A | B", familyLimit: 1024 },
    ]);
    const page = [
      "Intro",
      "<!-- BEGIN GENERATED: prometheus metric catalog -->",
      "stale",
      "<!-- END GENERATED: prometheus metric catalog -->",
      "Outro",
    ].join("\n");

    const next = replaceGeneratedBlock(page, block);

    expect(next.startsWith("Intro\n<!-- BEGIN GENERATED")).toBe(true);
    expect(next.endsWith("<!-- END GENERATED: prometheus metric catalog -->\nOutro")).toBe(true);
    expect(next).toContain("| `openclaw_fixture_total` | counter | 1,024 ");
    expect(next).toContain("A \\| B");
    expect(next).not.toContain("stale");
  });

  it("keeps the committed catalog page in sync with the exporter source", async () => {
    const { current, next } = await renderPrometheusMetricCatalogPage();

    expect(current).toBe(next);
  });
});
