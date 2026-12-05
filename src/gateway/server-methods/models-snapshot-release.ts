import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { takeConnectModelCatalogRelease } from "../server/ws-connection/connect-model-catalog-release.js";
import type { GatewayRequestHandlers } from "./types.js";

export const modelsSnapshotReleaseHandlers: GatewayRequestHandlers = {
  "models.snapshot.release": ({ req, client, respond }) => {
    if (req.params !== undefined) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "expected no params"));
      return;
    }
    const schedule = takeConnectModelCatalogRelease(client);
    respond(true, { released: Boolean(schedule) });
    schedule?.();
  },
};
