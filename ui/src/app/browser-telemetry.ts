import { canCallGatewayMethod, canPresentGatewayMethod } from "../lib/gateway-methods.ts";
import type { ApplicationConfigCapability } from "./config.ts";
import type { ApplicationGateway } from "./gateway.ts";
import { ignoreOptionalImportFailure } from "./stale-chunk-reload.ts";

/** Relay method registered by the diagnostics-otel plugin. */
export const BROWSER_TELEMETRY_EXPORT_METHOD = "diagnostics.otel.controlUi.export";
/** Error detail reason the relay sends when Control UI tracing is off. */
export const BROWSER_TELEMETRY_OFF_REASON = "control-ui-tracing-off";

/**
 * Loads browser telemetry once the document's Gateway opts in (bootstrap config) and lets this
 * client call the relay. Otherwise the Faro chunk is never requested and requests carry no
 * traceparent. Tracing stops for good when the connection switches Gateway or credentials, or the
 * Gateway turns it off; Faro is a page singleton, so it resumes only after a reload.
 */
export function startBrowserTelemetryWhenEnabled(
  gateway: ApplicationGateway,
  config: Pick<ApplicationConfigCapability, "current" | "subscribe">,
  basePath: string,
  isDocumentGateway: () => boolean,
): () => void {
  let started = false;
  let stopTelemetry: (() => void) | undefined;
  let revision = -1;
  let stopped = false;
  const unsubscribe: Array<() => void> = [];
  // Synchronous once loaded: the transport must not flush on the snapshot that retired it.
  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    for (const stopListener of unsubscribe) {
      stopListener();
    }
    stopTelemetry?.();
  };
  const start = async (sampleRate: number) => {
    try {
      const { startBrowserTelemetry } = await import("./browser-telemetry.runtime.ts");
      if (!stopped) {
        stopTelemetry = startBrowserTelemetry({
          gateway,
          basePath,
          sampleRate,
          appVersion: config.current.serverVersion,
          onTracingOff: stop,
        });
      }
    } catch (error) {
      ignoreOptionalImportFailure(error);
      stop();
      console.warn("[telemetry] Control UI tracing failed to start:", error);
    }
  };
  const check = () => {
    if (stopped) {
      return;
    }
    const telemetry = config.current.browserTelemetry;
    const { snapshot } = gateway;
    const eligible = canCallGatewayMethod(
      snapshot,
      BROWSER_TELEMETRY_EXPORT_METHOD,
      "operator.write",
    );
    if (started) {
      // The opt-in and any queued records belong to the Gateway connection that started tracing.
      // A temporary disconnect keeps them; a reconnect that loses the write scope does not.
      // A restarted Gateway advertises plugin methods shortly after hello, so a missing relay
      // only holds exports until it appears; a Gateway that turned tracing off refuses them.
      if (
        !telemetry ||
        gateway.connectionRevision !== revision ||
        (snapshot.phase === "connected" &&
          !canPresentGatewayMethod(snapshot, BROWSER_TELEMETRY_EXPORT_METHOD, "operator.write", {
            requireAdvertisement: false,
          }))
      ) {
        stop();
      }
      return;
    }
    if (!telemetry || !isDocumentGateway() || !eligible) {
      return;
    }
    revision = gateway.connectionRevision;
    started = true;
    void start(telemetry.sampleRate);
  };
  unsubscribe.push(gateway.subscribe(check), config.subscribe(check));
  check();
  return stop;
}
