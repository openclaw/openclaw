import net from "node:net";
import { retirePluginRuntimeListenerV1 } from "openclaw/plugin-sdk/process-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/retry-runtime";
import { effectiveBrowserRelayAuthRelease } from "./auth-release.js";
import { RelayOwnerClient } from "./owner-client.js";

const PORT_PROBE_TIMEOUT_MS = 750;

export async function isRelayPortServed(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (served: boolean): void => {
      socket.destroy();
      resolve(served);
    };
    socket.setTimeout(PORT_PROBE_TIMEOUT_MS, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function reconcileExtensionRelayOwner(params: {
  port: number;
  profile: string;
  token: string;
  allowLegacyAuth: boolean;
  signal: AbortSignal;
}): Promise<RelayOwnerClient | undefined> {
  const checkLegacyAuth = (status: { allowLegacyAuth: boolean }) => {
    if (!params.allowLegacyAuth && status.allowLegacyAuth) {
      throw new Error(
        "Existing relay permits legacy authentication; its owner must retire it before this stricter profile can use it.",
      );
    }
  };
  let client: RelayOwnerClient;
  try {
    client = await RelayOwnerClient.connect(params);
  } catch (cause) {
    const retired = await retirePluginRuntimeListenerV1({
      runtime: "browserRelayDaemon",
      port: params.port,
      signal: params.signal,
      verifyOwner: async () => {
        checkLegacyAuth(await RelayOwnerClient.inspectLegacy(params));
        return true;
      },
    });
    if (!retired) {
      throw new Error("Restart the older OpenClaw relay to finish the upgrade.", { cause });
    }
    const deadline = Date.now() + 5_000;
    while (await isRelayPortServed(params.port)) {
      if (Date.now() >= deadline) {
        throw new Error("The previous relay owner has not released its listener", { cause });
      }
      await sleepWithAbort(25, params.signal);
    }
    return undefined;
  }
  try {
    const status = await client.status();
    checkLegacyAuth(status);
    const desired = effectiveBrowserRelayAuthRelease();
    if (
      status.minimumAuthVersion === 2 &&
      (desired.minimumAuthVersion === 3 ||
        !desired.v2ExpiresAt ||
        !status.v2ExpiresAt ||
        Date.parse(status.v2ExpiresAt) > Date.parse(desired.v2ExpiresAt))
    ) {
      throw new Error(
        "The running relay allows older clients for longer than this installation. Restart its OpenClaw installation.",
      );
    }
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}
