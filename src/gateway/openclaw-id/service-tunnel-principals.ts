import { isIrohEndpointKey } from "../../../packages/openclaw-id-protocol/src/index.js";
import type { OpenClawIdAuthority } from "./authority.js";
import {
  clawOriginOfRecord,
  setOpenClawIdClawOriginResolver,
  setOpenClawIdLinkOriginResolver,
} from "./claw-origin.js";
import { setOpenClawIdOwnerAccountResolver } from "./owner-account.js";
import type { PublishOutcome } from "./publisher.js";
import type { OpenClawIdStatus } from "./service-status.js";
import {
  setOpenClawIdTunnelPrincipalLookup,
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdNodeDescriptionLookup,
  setOpenClawIdTunnelActivityRecorder,
  setOpenClawIdTunnelPrincipalResolver,
} from "./tunnel-principal.js";

/** Publishes local device authority independently of relay or Discovery availability. */
export function createTunnelPrincipalPublisher(params: {
  authority: () => Promise<OpenClawIdAuthority>;
  current: () => OpenClawIdAuthority | undefined;
  enabled: () => boolean;
  /** True while remote access serves the claw origin: tunnel up, keys accepted, binding current. */
  serving: () => boolean;
  warn: (message: string) => void;
}) {
  return {
    publish(): void {
      if (!params.enabled()) {
        return;
      }
      setOpenClawIdMemberAccountLookup(
        (accountId) =>
          params.enabled() &&
          Object.hasOwn(params.current()?.current()?.authority?.members ?? {}, accountId),
      );
      setOpenClawIdTunnelPrincipalResolver(async (peerKey) => {
        const owner = await params.authority();
        if (!params.enabled()) {
          return undefined;
        }
        const principal = await owner.resolvePeer(peerKey);
        if (principal) {
          void owner
            .recordSeen(peerKey)
            .catch((error: unknown) =>
              params.warn(`openclaw-id: could not record device activity: ${String(error)}`),
            );
        }
        return principal;
      });
      setOpenClawIdTunnelPrincipalLookup(
        (peerKey) => (params.enabled() ? params.current()?.currentPeer(peerKey) : undefined),
        async () => {
          if (params.enabled()) {
            await params.authority();
          }
        },
      );
      setOpenClawIdNodeDescriptionLookup((peerKey) =>
        params.enabled() && isIrohEndpointKey(peerKey)
          ? params.current()?.current()?.authority?.nodes[peerKey]?.description
          : undefined,
      );
      setOpenClawIdTunnelActivityRecorder((peerKey) => {
        if (params.enabled()) {
          void params
            .current()
            ?.recordSeen(peerKey)
            .catch((error: unknown) =>
              params.warn(`openclaw-id: could not record device activity: ${String(error)}`),
            );
        }
      });
      setOpenClawIdClawOriginResolver(() =>
        params.enabled() ? clawOriginOfRecord(params.current()?.current()) : undefined,
      );
      setOpenClawIdLinkOriginResolver(() =>
        params.enabled() && params.serving()
          ? clawOriginOfRecord(params.current()?.current())
          : undefined,
      );
      setOpenClawIdOwnerAccountResolver(() =>
        params.enabled()
          ? (params.current()?.current()?.discovery.owner_account_id ?? undefined)
          : undefined,
      );
    },
    stop(): void {
      setOpenClawIdMemberAccountLookup(undefined);
      setOpenClawIdNodeDescriptionLookup(undefined);
      setOpenClawIdTunnelActivityRecorder(undefined);
      setOpenClawIdTunnelPrincipalResolver(undefined);
      setOpenClawIdTunnelPrincipalLookup(undefined);
      setOpenClawIdClawOriginResolver(undefined);
      setOpenClawIdLinkOriginResolver(undefined);
      setOpenClawIdOwnerAccountResolver(undefined);
    },
  };
}

/**
 * True while remote access serves the claw's own origin: the tunnel can run, its keys are
 * accepted, and Discovery has not replaced this claw's binding with a newer one.
 */
export function servesClawOrigin(
  status: OpenClawIdStatus,
  lastPublish: PublishOutcome | undefined,
): boolean {
  return (
    status.state === "on" &&
    status.tunnel.state !== "stopped" &&
    status.tunnel.state !== "unavailable" &&
    !(lastPublish?.state === "failed" && lastPublish.code === "binding_superseded")
  );
}
