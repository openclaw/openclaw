import type { PrometheusMetricStore } from "./prometheus-metric-store.js";

export const CONTROL_UI_INTERACTIONS_METHOD = "diagnostics.prometheus.controlUi.interactions";

const CONTROL_UI_INTERACTION_BUCKETS = [0.025, 0.05, 0.1, 0.2, 0.5, 1, 2, 5];
const MAX_SAMPLES_PER_BATCH = 256;
const MAX_DURATION_SECONDS = 600;

const ALLOWED_INTERACTIONS = new Set([
  "app_open",
  "reconnect",
  "switch_session",
  "send",
  "stop",
  "create_session",
  "search_palette",
  "search_session",
  "session_edit",
  "sidebar_update",
  "settings_open",
  "approval_resolve",
  "other",
]);

const ALLOWED_OUTCOMES = new Set(["ok", "error", "timeout", "abandoned"]);

export class ControlUiInteractionInputError extends Error {}

export function createControlUiInteractionRecorder(store: PrometheusMetricStore) {
  const labels = { interaction: "", outcome: "" };

  return (params: unknown): { accepted: number } => {
    if (typeof params !== "object" || params === null) {
      throw new ControlUiInteractionInputError("Expected object parameters.");
    }
    const samples = "samples" in params ? params.samples : undefined;
    if (!Array.isArray(samples)) {
      throw new ControlUiInteractionInputError("Expected samples array.");
    }
    if (samples.length > MAX_SAMPLES_PER_BATCH) {
      throw new ControlUiInteractionInputError(
        `Send at most ${MAX_SAMPLES_PER_BATCH} interaction samples per batch.`,
      );
    }

    let accepted = 0;
    for (const entry of samples) {
      if (typeof entry !== "object" || entry === null) {
        continue;
      }
      const interaction = "interaction" in entry ? entry.interaction : undefined;
      const outcome = "outcome" in entry ? entry.outcome : undefined;
      const durationMs = "durationMs" in entry ? entry.durationMs : undefined;
      if (
        typeof interaction !== "string" ||
        !ALLOWED_INTERACTIONS.has(interaction) ||
        typeof outcome !== "string" ||
        !ALLOWED_OUTCOMES.has(outcome) ||
        typeof durationMs !== "number" ||
        !Number.isFinite(durationMs) ||
        durationMs < 0
      ) {
        continue;
      }
      const seconds = Math.min(durationMs / 1000, MAX_DURATION_SECONDS);
      labels.interaction = interaction;
      labels.outcome = outcome;
      store.histogram(
        "openclaw_control_ui_interaction_seconds",
        "Control UI interaction latency from user input to visible paint in seconds.",
        labels,
        seconds,
        CONTROL_UI_INTERACTION_BUCKETS,
      );
      accepted += 1;
    }

    return { accepted };
  };
}
