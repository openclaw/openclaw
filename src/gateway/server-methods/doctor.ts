import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  DoctorMemoryEmbeddingRuntimePayload,
  DoctorMemoryStatusPayload,
} from "../../../packages/gateway-protocol/src/doctor-memory.js";
import { formatErrorMessage as formatError } from "../../infra/errors.js";
import { readMemorySearchManagerStatus } from "../../memory-host-sdk/host/types.js";
import {
  getActiveMemorySearchManagerCore,
  resolveActiveMemoryBackendConfig,
} from "../../plugins/memory-runtime.js";
import {
  respondProviderMemoryStatus,
  SKIPPED_MEMORY_EMBEDDING_PROBE,
} from "./doctor-memory-provider-status.js";
import { resolveDoctorMemoryAgent } from "./doctor-memory-target.js";
import type { GatewayRequestHandlers } from "./types.js";

export type {
  DoctorMemoryStatusPayload,
  DoctorMemoryEmbeddingRuntimePayload,
} from "../../../packages/gateway-protocol/src/doctor-memory.js";

export const createDoctorHandlers = (): GatewayRequestHandlers => ({
  "doctor.memory.status": async ({
    respond,
    context,
    params,
    client,
    signal,
    hasCurrentClientAuthority,
  }) => {
    const resolved = resolveDoctorMemoryAgent(context, params, respond, client);
    if (!resolved) {
      return;
    }
    const { cfg, agentId } = resolved;
    const backend = resolveActiveMemoryBackendConfig({ cfg, agentId });
    if (backend?.backend === "provider-runtime") {
      await respondProviderMemoryStatus({
        cfg,
        agentId,
        providerId: backend.providerId,
        respond,
        context,
        client,
        signal,
        hasCurrentClientAuthority,
      });
      return;
    }
    const { manager, error, searchRuntimeRegistered } = await getActiveMemorySearchManagerCore({
      cfg,
      agentId,
      purpose: "status",
    });
    if (!manager) {
      const payload: DoctorMemoryStatusPayload = {
        agentId,
        searchRuntimeRegistered,
        embedding: {
          ok: false,
          error: error ?? "memory search unavailable",
        },
      };
      respond(true, payload, undefined);
      return;
    }

    try {
      let status = await readMemorySearchManagerStatus(manager);
      const shouldProbe = params.probe === true || params.deep === true;
      let embedding = shouldProbe
        ? await manager.probeEmbeddingAvailability()
        : (manager.getCachedEmbeddingAvailability?.() ?? SKIPPED_MEMORY_EMBEDDING_PROBE);
      if (shouldProbe) {
        status = await readMemorySearchManagerStatus(manager);
      }
      if (!embedding.ok && !embedding.error) {
        embedding = { ok: false, error: "memory embeddings unavailable" };
      }
      const payload: DoctorMemoryStatusPayload = {
        agentId,
        provider: status.provider,
        embedding,
        embeddingRuntime: (() => {
          const runtime = asOptionalRecord(asOptionalRecord(status.custom)?.llamaCppRuntime);
          return runtime?.engine === "llama.cpp"
            ? (runtime as DoctorMemoryEmbeddingRuntimePayload)
            : undefined;
        })(),
      };
      respond(true, payload, undefined);
    } catch (err) {
      const payload: DoctorMemoryStatusPayload = {
        agentId,
        embedding: {
          ok: false,
          error: `gateway memory check failed: ${formatError(err)}`,
        },
      };
      respond(true, payload, undefined);
    } finally {
      await manager.close?.().catch(() => {});
    }
  },
});
