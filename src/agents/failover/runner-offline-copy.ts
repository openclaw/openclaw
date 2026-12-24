import type { RunFailurePresentation } from "../../shared/run-failure-notice.js";

export const RUNNER_OFFLINE_PRESENTATION = {
  title: "The device runner is offline.",
  description: "Reconnect it, retry later, or bring the session back to this gateway.",
  recoveries: ["retry"],
} satisfies RunFailurePresentation;
