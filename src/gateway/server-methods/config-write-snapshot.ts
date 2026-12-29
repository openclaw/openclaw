import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { readConfigFileSnapshotForWrite, resolveConfigSnapshotHash } from "../../config/io.js";
import { ConfigMutationConflictError } from "../../config/mutation-conflict.js";
import { redactToolDetail } from "../../logging/redact.js";
import { invalidateConfigGetResponseCache } from "../config-get-response.js";
import type { GatewayConfigRevisionProjector } from "../config-revision-token.js";
import { resolveBaseHashParam } from "./base-hash.js";
import { respondError } from "./response.js";
import type { RespondFn } from "./types.js";

function requireConfigBaseHash(
  params: unknown,
  snapshot: Awaited<ReturnType<typeof readConfigFileSnapshotForWrite>>["snapshot"],
  respond: RespondFn,
  revisionProjector: GatewayConfigRevisionProjector,
): boolean {
  if (!snapshot.exists) {
    return true;
  }
  const snapshotHash = resolveConfigSnapshotHash(snapshot);
  const baseHash = resolveBaseHashParam(params);
  if (!snapshotHash || !baseHash) {
    respondError(
      respond,
      ErrorCodes.INVALID_REQUEST,
      `config base hash ${snapshotHash ? "required" : "unavailable"}; re-run config.get and retry`,
    );
    return false;
  }
  if (baseHash !== revisionProjector.projectRawHash(snapshotHash)) {
    respondConfigMutationConflict(
      respond,
      new ConfigMutationConflictError("config changed since last load"),
    );
    return false;
  }
  return true;
}

export async function readConfigWriteSnapshotOrRespond(
  params: unknown,
  respond: RespondFn,
  revisionProjector: GatewayConfigRevisionProjector,
): Promise<Awaited<ReturnType<typeof readConfigFileSnapshotForWrite>> | null> {
  const result = await readConfigFileSnapshotForWrite();
  if (!requireConfigBaseHash(params, result.snapshot, respond, revisionProjector)) {
    return null;
  }
  return result;
}

export function respondConfigMutationConflict(
  respond: RespondFn,
  error: ConfigMutationConflictError,
): void {
  invalidateConfigGetResponseCache();
  respondError(
    respond,
    ErrorCodes.INVALID_REQUEST,
    redactToolDetail(
      error.retryable
        ? `${error.message}; re-run config.get and retry`
        : `${error.message}; reload config and review the fresh configuration before saving again`,
    ),
    { details: error.details, retryable: error.retryable },
  );
}
