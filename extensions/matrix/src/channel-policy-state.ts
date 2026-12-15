import { isDeepStrictEqual } from "node:util";
import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { hasExplicitMatrixAccountConfig } from "./matrix/account-config.js";
import type { CoreConfig, MatrixConfig } from "./types.js";

type MatrixPolicyProjection = {
  originallyConfigured: boolean;
  source: MatrixConfig;
  rooms: MatrixConfig["groups"];
};

const projections = resolveGlobalMap<string, MatrixPolicyProjection>(
  Symbol.for("openclaw.matrix.room-tool-policy-projections"),
  "close-and-restart",
);

export function registerMatrixRoomToolPolicyProjection(params: {
  cfg: CoreConfig;
  accountId: string;
  source: MatrixConfig;
  rooms: MatrixConfig["groups"];
}): () => void {
  const accountId = normalizeAccountId(params.accountId);
  const projection = {
    originallyConfigured: hasExplicitMatrixAccountConfig(params.cfg, accountId),
    source: params.source,
    rooms: params.rooms,
  };
  projections.set(accountId, projection);
  return () => {
    if (projections.get(accountId) === projection) {
      projections.delete(accountId);
    }
  };
}

export function resolveMatrixRoomToolPolicyProjection(params: {
  cfg: CoreConfig;
  accountId?: string | null;
  config: MatrixConfig;
}): MatrixConfig["groups"] {
  const accountId = normalizeAccountId(params.accountId);
  const projection = projections.get(accountId);
  return projection &&
    (!projection.originallyConfigured || hasExplicitMatrixAccountConfig(params.cfg, accountId)) &&
    isDeepStrictEqual(projection.source, params.config)
    ? projection.rooms
    : (params.config.groups ?? params.config.rooms);
}
