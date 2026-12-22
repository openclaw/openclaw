import type { DiagnosticsTimelineOptions as EmbeddedAgentPreparationTimingOptions } from "../../../infra/diagnostics-timeline.js";
import { measureDiagnosticsTimelineSpan } from "../../../infra/diagnostics-timeline.js";

export function measureEmbeddedAgentPreparation<T>(
  stage: string,
  run: () => Promise<T> | T,
  options: Pick<EmbeddedAgentPreparationTimingOptions, "config"> = {},
): Promise<T> {
  return measureDiagnosticsTimelineSpan("agent.prepare", run, {
    config: options.config,
    phase: "agent.prepare",
    attributes: { stage },
  });
}
