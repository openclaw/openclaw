import { isDiagnosticsEnabled } from "openclaw/plugin-sdk/diagnostic-runtime";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  CONTROL_UI_INTERACTIONS_METHOD,
  ControlUiInteractionInputError,
} from "./src/service-control-ui-interactions.js";
import { createDiagnosticsPrometheusExporter } from "./src/service.js";

const exporter = createDiagnosticsPrometheusExporter();

export default definePluginEntry({
  id: "diagnostics-prometheus",
  name: "Diagnostics Prometheus",
  description: "Expose OpenClaw diagnostics metrics in Prometheus text format",
  register(api) {
    api.registerService(exporter.service);
    api.registerHttpRoute({
      path: "/api/diagnostics/prometheus",
      auth: "gateway",
      match: "exact",
      gatewayRuntimeScopeSurface: "trusted-operator",
      handler: exporter.handler,
    });
    if (isDiagnosticsEnabled(api.config)) {
      api.registerGatewayMethod(
        CONTROL_UI_INTERACTIONS_METHOD,
        ({ params, respond }) => {
          try {
            const result = exporter.recordControlUiInteractions(params);
            if (!result) {
              respond(false, undefined, {
                code: "UNAVAILABLE",
                message: "Diagnostics metrics are off. Enable diagnostics.enabled.",
                details: { reason: "diagnostics-disabled" },
              });
              return;
            }
            respond(true, result);
          } catch (error) {
            if (!(error instanceof ControlUiInteractionInputError)) {
              throw error;
            }
            respond(false, undefined, { code: "INVALID_REQUEST", message: error.message });
          }
        },
        { scope: "operator.write" },
      );
    }
  },
});
