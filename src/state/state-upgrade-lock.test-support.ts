import { acquireGatewayLock, type GatewayLockHandle } from "../infra/gateway-lock.js";

export async function withUpgradeLock(
  env: NodeJS.ProcessEnv,
  run: (lock: GatewayLockHandle) => Promise<void>,
) {
  const lock = await acquireGatewayLock({ env, role: "sqlite-maintenance", allowInTests: true });
  if (!lock) {
    throw new Error("Expected a SQLite maintenance lock for the state upgrade");
  }
  try {
    await run(lock);
  } finally {
    await lock.release();
  }
}
