import { captureGatewayInstallationTrial } from "../gateway/stale-install.js";
import { announceReady } from "./gateway-trial.js";

const read = () => ({ ready: true, coreReady: true, failing: [], uptimeMs: 1 });
await captureGatewayInstallationTrial(
  Object.assign(read, { prepare: async () => ({ publish: read }) }),
);
process.stdin.resume();
await announceReady("wire-build");
process.send!({ fixture: "returned" });
