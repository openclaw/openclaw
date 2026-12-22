import type { BundleMcpSession } from "./agent-bundle-mcp-runtime-shared.js";
import { runInDetachedMcpStartupContext } from "./mcp-startup-backoff.js";
export async function subscribeToMcpCatalog(
  session: BundleMcpSession,
  isRetired: () => boolean,
  invalidateCatalog: () => void,
): Promise<void> {
  if (
    session.nativeBridge &&
    session.client.getProtocolEra() === "modern" &&
    !session.nativeSubscription
  ) {
    const subscribedSession = session;
    const bridge = session.nativeBridge;
    await runInDetachedMcpStartupContext(async () => {
      const subscription = await bridge.listenForCatalogChanges(subscribedSession.requestTimeoutMs);
      subscribedSession.nativeSubscription = subscription;
      void subscription?.closed.then(() => {
        subscribedSession.nativeSubscription = undefined;
        if (!subscribedSession.retiring && !isRetired()) {
          invalidateCatalog();
          subscribedSession.nativeBridge?.emit({ kind: "invalidated" });
        }
      });
    });
  }
}
