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
          message: "SECRET_USER_PROMPT_SHOULD_NEVER_APPEAR",
          sessionKey: "agent:main:private-session",
          url: "https://example.invalid/chat/secret-title",
        },
        { interaction: "switch_session", outcome: "ok", durationMs: 180 },
        { interaction: "session_edit", outcome: "ok", durationMs: 95 },
        { interaction: "settings_open", outcome: "abandoned", durationMs: 1400 },
        { interaction: "app_open", outcome: "timeout", durationMs: 2400 },
        { interaction: "not_in_allowlist", outcome: "ok", durationMs: 10 },
        { interaction: "send", outcome: "invalid_outcome", durationMs: 10 },
        { interaction: "send", outcome: "ok", durationMs: -5 },
      ],
    });

    expect(result).toEqual({ accepted: 5 });
    const text = store.render().toString("utf8");
    expect(text).toContain("# TYPE openclaw_control_ui_interaction_seconds histogram");
    expect(text).toContain(
      'openclaw_control_ui_interaction_seconds_bucket{interaction="send",le="0.025",outcome="ok"} 0',
    );
    expect(text).toContain(
      'openclaw_control_ui_interaction_seconds_bucket{interaction="send",le="0.05",outcome="ok"} 1',
    );
    expect(text).toContain(
      'openclaw_control_ui_interaction_seconds_bucket{interaction="switch_session",le="0.1",outcome="ok"} 0',
    );
    expect(text).toContain(
      'openclaw_control_ui_interaction_seconds_bucket{interaction="switch_session",le="0.2",outcome="ok"} 1',
    );
    expect(text).toContain(
      'openclaw_control_ui_interaction_seconds_count{interaction="session_edit",outcome="ok"} 1',
    );
    expect(text).toContain(
      'openclaw_control_ui_interaction_seconds_count{interaction="settings_open",outcome="abandoned"} 1',
    );
    expect(text).toContain(
      'openclaw_control_ui_interaction_seconds_count{interaction="app_open",outcome="timeout"} 1',
    );
    expect(text).not.toContain("SECRET_USER_PROMPT");
    expect(text).not.toContain("private-session");
    expect(text).not.toContain("secret-title");
    expect(text).not.toContain("not_in_allowlist");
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
          durationMs: 10,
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
