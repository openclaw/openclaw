import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";

const ACP_BACKEND_READY_TIMEOUT_MS = 5_000;
const ACP_BACKEND_READY_POLL_MS = 50;

export async function waitForAcpRuntimeBackendReady(backendId?: string): Promise<boolean> {
  const { getAcpRuntimeBackend } = await import("../acp/runtime/registry.js");
  const deadline =
    performance.now() + resolveTimeoutMs("gateway.acp-backend-ready", ACP_BACKEND_READY_TIMEOUT_MS);

  do {
    const backend = getAcpRuntimeBackend(backendId);
    if (backend) {
      try {
        if (!backend.healthy || backend.healthy()) {
          return true;
        }
      } catch {}
    }
    await sleep(ACP_BACKEND_READY_POLL_MS, undefined, { ref: false });
  } while (performance.now() < deadline);

  return false;
}
