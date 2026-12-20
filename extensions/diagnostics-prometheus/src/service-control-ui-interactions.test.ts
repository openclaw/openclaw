import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import plugin from "../index.js";
import { createPrometheusMetricStore } from "./prometheus-metric-store.js";
import {
  CONTROL_UI_INTERACTIONS_METHOD,
  ControlUiInteractionInputError,
  createControlUiInteractionRecorder,
} from "./service-control-ui-interactions.js";

describe("Control UI interaction Prometheus recorder", () => {
  it("records openclaw_control_ui_interaction_seconds with required buckets and ignores extra fields", () => {
    const store = createPrometheusMetricStore();
    const record = createControlUiInteractionRecorder(store);

    const result = record({
      samples: [
        {
          interaction: "send",
          outcome: "ok",
          durationMs: 42,
          message: "secret user prompt",
          sessionKey: "agent:main:secret-session",
          title: "Private Title",
        },
        { interaction: "send", outcome: "ok", durationMs: 180 },
        { interaction: "switch_session", outcome: "error", durationMs: 620 },
        { interaction: "app_open", outcome: "ok", durationMs: 1_500 },
        { interaction: "unknown_interaction", outcome: "ok", durationMs: 10 },
        { interaction: "send", outcome: "bogus", durationMs: 10 },
        { interaction: "send", outcome: "ok", durationMs: -5 },
        { interaction: "send", outcome: "ok", durationMs: Number.NaN },
      ],
    });

    expect(result).toEqual({ accepted: 4 });
    const rendered = store.render().toString("utf8");
    expect(rendered).toContain("# TYPE openclaw_control_ui_interaction_seconds histogram");
    for (const le of ["0.025", "0.05", "0.1", "0.2", "0.5", "1", "2", "5", "+Inf"]) {
      expect(rendered).toContain(
        `openclaw_control_ui_interaction_seconds_bucket{interaction="send",le="${le}",outcome="ok"}`,
      );
    }
    expect(rendered).toContain(
      'openclaw_control_ui_interaction_seconds_bucket{interaction="send",le="0.05",outcome="ok"} 1',
    );
    expect(rendered).toContain(
      'openclaw_control_ui_interaction_seconds_bucket{interaction="send",le="0.2",outcome="ok"} 2',
    );
    expect(rendered).toContain(
      'openclaw_control_ui_interaction_seconds_count{interaction="send",outcome="ok"} 2',
    );
    expect(rendered).toContain(
      'openclaw_control_ui_interaction_seconds_count{interaction="switch_session",outcome="error"} 1',
    );
    expect(rendered).toContain(
      'openclaw_control_ui_interaction_seconds_count{interaction="app_open",outcome="ok"} 1',
    );
    expect(rendered).not.toContain("secret user prompt");
    expect(rendered).not.toContain("secret-session");
    expect(rendered).not.toContain("Private Title");
    expect(rendered).not.toContain("unknown_interaction");
  });

  it("rejects malformed or oversized batches", () => {
    const store = createPrometheusMetricStore();
    const record = createControlUiInteractionRecorder(store);

    expect(() => record(null)).toThrow(ControlUiInteractionInputError);
    expect(() => record({})).toThrow(ControlUiInteractionInputError);
    expect(() =>
      record({
        samples: Array.from({ length: 257 }, () => ({
          interaction: "send",
          outcome: "ok",
          durationMs: 12,
        })),
      }),
    ).toThrow(ControlUiInteractionInputError);
  });

  it("aggregates batches in place with low main-thread cost", () => {
    const store = createPrometheusMetricStore();
    const record = createControlUiInteractionRecorder(store);
    const batch = {
      samples: Array.from({ length: 32 }, (_, i) => ({
        interaction: i % 2 === 0 ? "send" : "switch_session",
        outcome: "ok",
        durationMs: 20 + (i % 8) * 15,
      })),
    };
    // Warm up series creation once.
    record(batch);
    const iterations = 1_000;
    const start = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      record(batch);
    }
    const perBatchMs = (performance.now() - start) / iterations;
    expect(perBatchMs).toBeLessThan(2);
  });

  it("registers the ingestion RPC when diagnostics.enabled is omitted or true, and skips it when false", () => {
    const runRegistration = (config: Record<string, unknown>) => {
      const methods: string[] = [];
      plugin.register({
        config,
        registerService: () => {},
        registerHttpRoute: () => {},
        registerGatewayMethod: (method: string) => {
          methods.push(method);
        },
      } as unknown as Parameters<typeof plugin.register>[0]);
      return methods;
    };

    expect(runRegistration({})).toContain(CONTROL_UI_INTERACTIONS_METHOD);
    expect(runRegistration({ diagnostics: { enabled: true } })).toContain(
      CONTROL_UI_INTERACTIONS_METHOD,
    );
    expect(runRegistration({ diagnostics: { enabled: false } })).not.toContain(
      CONTROL_UI_INTERACTIONS_METHOD,
    );
  });
});
