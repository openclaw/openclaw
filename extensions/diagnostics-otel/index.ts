import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createDiagnosticsOtelService } from "./runtime-api.js";
import {
  CONTROL_UI_TELEMETRY_EXPORT_METHOD,
  ControlUiTelemetryInputError,
  createControlUiTelemetryRelay,
} from "./src/service-control-ui-relay.js";

export default definePluginEntry({
  id: "diagnostics-otel",
  name: "Diagnostics OpenTelemetry",
  description: "Export diagnostics events to OpenTelemetry",
  register(api) {
    const controlUiRelay = createControlUiTelemetryRelay();
    const service = createDiagnosticsOtelService(controlUiRelay, api.runtime.version);
    api.registerService({
      ...service,
      async start(ctx) {
        const dropped = await controlUiRelay.starting(async () => service.start(ctx));
        if (dropped > 0) {
          ctx.logger.warn(
            `diagnostics-otel: dropped ${dropped} Control UI telemetry batches received while starting`,
          );
        }
      },
    });
    api.registerGatewayMethod(
      CONTROL_UI_TELEMETRY_EXPORT_METHOD,
      ({ params, respond }) => {
        if (!controlUiRelay.accepting) {
          respond(false, undefined, {
            code: "UNAVAILABLE",
            message:
              "Control UI tracing is off. Set diagnostics.otel.controlUi with an OTLP trace exporter.",
            details: { reason: "control-ui-tracing-off" },
          });
          return;
        }
        try {
          respond(true, controlUiRelay.relay(params));
        } catch (error) {
          if (!(error instanceof ControlUiTelemetryInputError)) {
            throw error;
          }
          respond(false, undefined, { code: "INVALID_REQUEST", message: error.message });
        }
      },
      // Submitting records to the configured collector is an external write.
      { scope: "operator.write" },
    );
  },
});
