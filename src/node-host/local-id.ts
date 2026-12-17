import { resolveStateDir } from "../config/paths.js";
import { loadDeviceIdentityIfPresentAsync } from "../infra/device-identity-async.js";

const localNodeIdByStateDir = new Map<string, string | Promise<string | null>>();

export async function resolveLocalNodeId(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const stateDir = resolveStateDir(env);
  const cached = localNodeIdByStateDir.get(stateDir);
  if (cached) {
    return cached;
  }
  const pending = loadDeviceIdentityIfPresentAsync({ env }).then(
    (identity) => {
      const nodeId = identity?.deviceId ?? null;
      if (nodeId) {
        localNodeIdByStateDir.set(stateDir, nodeId);
      } else {
        localNodeIdByStateDir.delete(stateDir);
      }
      return nodeId;
    },
    (error: unknown) => {
      localNodeIdByStateDir.delete(stateDir);
      throw error;
    },
  );
  localNodeIdByStateDir.set(stateDir, pending);
  return pending;
}
