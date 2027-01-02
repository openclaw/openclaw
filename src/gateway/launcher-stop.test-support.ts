import { once } from "node:events";
import { withDiagnosticPhase } from "../logging/diagnostic-phase.js";
import { createPreparedReadinessFixture } from "./server/readiness.test-support.js";
import {
  captureGatewayInstallationTrial,
  registerGatewayInstallationReplacementHandler,
} from "./stale-install.js";

registerGatewayInstallationReplacementHandler(() => {});
await captureGatewayInstallationTrial(
  createPreparedReadinessFixture(() => ({
    ready: false,
    coreReady: false,
    failing: ["startup-sidecars"],
    uptimeMs: 1,
  })),
);
process.channel?.ref();
await withDiagnosticPhase("gateway.request-runtime", () =>
  withDiagnosticPhase("sessions.materialize", async () => {
    process.send!("waiting");
    await once(process, "disconnect");
  }),
);
