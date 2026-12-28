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
  type ScheduledOwnerLookup,
  setOpenClawIdTunnelPrincipalLookup,
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdNodeDescriptionLookup,
  setOpenClawIdTunnelActivityRecorder,
  setOpenClawIdTunnelPrincipalResolver,
} from "./tunnel-principal.js";

const LINK_REFUSALS = new Set(["binding_superseded", "keys_missing", "key_mismatch"]);

export function createTunnelPrincipalPublisher(params: {
  authority: () => Promise<OpenClawIdAuthority>;
  current: () => OpenClawIdAuthority | undefined;
  enabled: () => boolean;
  scheduledOwner: ScheduledOwnerLookup;
  status: () => OpenClawIdStatus;
  warn: (message: string) => void;
}) {
  let linkRefused = false;
  const serving = () => {
    const status = params.status();
    return (
      !linkRefused &&
      status.state === "on" &&
      status.tunnel.state !== "stopped" &&
      status.tunnel.state !== "unavailable"
    );
  };
  return {
    observePublication(outcome: PublishOutcome): PublishOutcome {
      if (outcome.state === "published") {
        linkRefused = false;
      } else if (outcome.state === "failed" && LINK_REFUSALS.has(outcome.code)) {
        linkRefused = true;
      }
      return outcome;
    },
    publish(): void {
      if (!params.enabled()) {
        return;
      }
      setOpenClawIdMemberAccountLookup(
        (accountId) =>
          params.enabled() &&
          (Object.hasOwn(params.current()?.current()?.authority?.members ?? {}, accountId) ||
            params
              .current()
              ?.current()
              ?.client_trust?.subjects.some(
                (s) => s.member && s.registration.accountId === accountId,
              ) === true),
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
        params.scheduledOwner,
      );
      setOpenClawIdNodeDescriptionLookup((peerKey) =>
        params.enabled() && isIrohEndpointKey(peerKey)
          ? (params
              .current()
              ?.current()
              ?.client_trust?.nodes?.find((n) => n.peerKey === peerKey)?.description ??
            params.current()?.current()?.authority?.nodes[peerKey]?.description)
          : undefined,
      );
      setOpenClawIdTunnelActivityRecorder((peerKey, kind) => {
        if (params.enabled()) {
          void params
            .current()
            ?.recordSeen(peerKey, kind)
            .catch((error: unknown) =>
              params.warn(`openclaw-id: could not record device activity: ${String(error)}`),
            );
        }
      });
      setOpenClawIdClawOriginResolver(() =>
        params.enabled() ? clawOriginOfRecord(params.current()?.current()) : undefined,
      );
      setOpenClawIdLinkOriginResolver(() => {
        const record = params.current()?.current();
        return params.enabled() &&
          serving() &&
          record?.binding &&
          record.discovery.published_binding_seq >= record.binding.body.binding_seq
          ? clawOriginOfRecord(record)
          : undefined;
      });
      setOpenClawIdOwnerAccountResolver(() =>
        params.enabled()
          ? (params.current()?.current()?.client_trust?.publicBinding?.accountId ??
            params.current()?.current()?.discovery.owner_account_id ??
            undefined)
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
