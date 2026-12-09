import { retirePluginRuntimeListenerV1 } from "openclaw/plugin-sdk/process-runtime";
import { effectiveBrowserRelayAuthRelease } from "./auth-release.js";
import { RelayOwnerClient } from "./owner-client.js";
import type { RelayOwnerStatus } from "./owner-protocol.js";

export function relayOwnerPolicyMatches(
  status: RelayOwnerStatus,
  allowLegacyAuth: boolean,
): boolean {
  const desired = effectiveBrowserRelayAuthRelease();
  return (
    (allowLegacyAuth || !status.allowLegacyAuth) &&
    status.minimumAuthVersion >= desired.minimumAuthVersion &&
    (status.minimumAuthVersion === 3 ||
      (status.v2ExpiresAt !== null &&
        desired.v2ExpiresAt !== null &&
        Date.parse(status.v2ExpiresAt) <= Date.parse(desired.v2ExpiresAt)))
  );
}

export async function reconcileExtensionRelayOwner(params: {
  port: number;
  profile: string;
  token: string;
  allowLegacyAuth: boolean;
  signal: AbortSignal;
}): Promise<{ client: RelayOwnerClient; status: RelayOwnerStatus } | undefined> {
  let client: RelayOwnerClient | undefined;
  let status: RelayOwnerStatus;
  try {
    client = await RelayOwnerClient.connect(params);
    status = await client.status();
  } catch (error) {
    await client?.close();
    client = undefined;
    try {
      status = await RelayOwnerClient.inspectLegacy(params);
    } catch {
      throw error;
    }
  }
  if (client && relayOwnerPolicyMatches(status, params.allowLegacyAuth)) {
    return { client, status };
  }
  try {
    if (client && status.canRetire) {
      await client.retire();
      return undefined;
    }
    const retired = await retirePluginRuntimeListenerV1({
      runtime: "browserRelayDaemon",
      port: params.port,
      signal: params.signal,
      verifyOwner: async () => {
        const current = client
          ? await client.status()
          : await RelayOwnerClient.inspectLegacy(params);
        if (client) {
          await client.close();
          client = undefined;
        }
        return !current.canRetire && !relayOwnerPolicyMatches(current, params.allowLegacyAuth);
      },
    });
    if (!retired) {
      throw new Error(
        "The existing relay owner cannot enforce this authentication deadline. Restart its OpenClaw installation before using this profile.",
      );
    }
    return undefined;
  } finally {
    await client?.close();
  }
}
