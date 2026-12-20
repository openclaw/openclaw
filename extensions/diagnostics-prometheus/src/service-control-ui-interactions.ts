import type { PrometheusMetricStore } from "./prometheus-metric-store.js";

/** Gateway WS method the Control UI calls with batched click-to-paint interaction timings. */
export const CONTROL_UI_INTERACTIONS_METHOD = "diagnostics.prometheus.controlUi.interactions";
const CONTROL_UI_INTERACTION_BUCKETS_SECONDS = [0.025, 0.05, 0.1, 0.2, 0.5, 1, 2, 5] as const;

const CONTROL_UI_INTERACTION_IDS = [
  "app_open",
  "reconnect",
  "switch_session",
  "send",
  "stop",
  "create_session",
  "search_palette",
  "search_session",
  "sidebar_update",
  "settings_open",
  "approval_resolve",
  "other",
] as const;

const CONTROL_UI_INTERACTION_OUTCOMES = ["ok", "error", "timeout"] as const;

const ALLOWED_INTERACTIONS: ReadonlySet<string> = new Set(CONTROL_UI_INTERACTION_IDS);
const ALLOWED_OUTCOMES: ReadonlySet<string> = new Set(CONTROL_UI_INTERACTION_OUTCOMES);
const MAX_SAMPLES_PER_BATCH = 256;
const MAX_DURATION_MS = 600_000;

export class ControlUiInteractionInputError extends Error {}

export function createControlUiInteractionRecorder(store: PrometheusMetricStore) {
  const labels = { interaction: "", outcome: "" };

  return (params: unknown): { accepted: number } => {
    if (typeof params !== "object" || params === null || Array.isArray(params)) {
      throw new ControlUiInteractionInputError("Expected an interaction batch object.");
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
      labels.interaction = interaction;
      labels.outcome = outcome;
      const clampedSeconds = Math.min(durationMs, MAX_DURATION_MS) / 1000;
      store.histogram(
        "openclaw_control_ui_interaction_seconds",
        "Control UI interaction latency from user input to visible paint in seconds.",
        labels,
        clampedSeconds,
        CONTROL_UI_INTERACTION_BUCKETS_SECONDS,
      );
      accepted += 1;
    }

    return { accepted };
  };
}
