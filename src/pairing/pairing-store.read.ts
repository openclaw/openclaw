import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import { captureOpenClawStateReadWorkerContext } from "../state/openclaw-state-worker-context.js";
import { resolveAllowFromAccountId, safeChannelKey } from "./pairing-store-keys.js";
import type { PairingChannel } from "./pairing-store.types.js";

export async function readChannelAllowFromStore(
  channel: PairingChannel,
  env: NodeJS.ProcessEnv = process.env,
  accountId?: string,
): Promise<string[]> {
  const resolvedAccountId = resolveAllowFromAccountId(accountId);
  const channelKey = safeChannelKey(channel);
  const context = captureOpenClawStateReadWorkerContext({ env });
  const result = await executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    { type: "pairing.allowFrom", input: { channel: channelKey, accountId: resolvedAccountId } },
    { context, current: true },
  );
  if (result === undefined) {
    const allowFrom: Record<string, string[]> = {};
    return (allowFrom[resolvedAccountId] ?? []).slice();
  }
  return result.entries;
}
