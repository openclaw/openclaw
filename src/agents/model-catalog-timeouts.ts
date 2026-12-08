import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "../../packages/gateway-client/src/timeouts.js";

export const MODEL_CATALOG_WAIT_MS = (DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS * 2) / 3;

export const MODEL_RUNTIME_PROVIDER_DISCOVERY_TIMEOUT_MS = 5_000;

// Explicit catalog refreshes allow slow providers without extending ordinary preparation.
export const PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS = 180_000;
