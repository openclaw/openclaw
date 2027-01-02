import type {
  Channel,
  IrohEndpointKey,
  MemberRole,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { OpenClawIdAuthority } from "./authority.js";

export type OpenClawIdConnectionIdentity =
  | { kind: "local"; accountEmail: string | null; accountName: string | null }
  | { kind: "none" }
  | {
      kind: "owner";
      deviceLabel: string | null;
      ownerAccountId: string | null;
      accountEmail: string | null;
      accountName: string | null;
    }
  | {
      kind: "member";
      role: MemberRole;
      accountId: string;
      email: string | null;
      displayName: string | null;
      invitedBy: { name: string | null; email: string | null } | null;
    };

export function createOpenClawIdConnectionAccess(params: {
  enabled: () => boolean;
  getAuthority: () => Promise<OpenClawIdAuthority>;
}) {
  const prepareOwnerClientCheck = async (
    channel: Exclude<Channel, "mailbox"> | undefined,
    peerKey: string | undefined,
  ): Promise<() => boolean> => {
    if (!params.enabled()) {
      return () => false;
    }
    const check =
      channel === "local_operator"
        ? () => true
        : channel === "tunnel" && peerKey
          ? await (await params.getAuthority()).prepareOwnerPeerCheck(peerKey)
          : () => false;
    return () => params.enabled() && check();
  };

  return {
    prepareOwnerClientCheck,
    /**
     * Whether a connection hears that People changed. Includes v2 owner devices, which
     * prepareOwnerClientCheck excludes because it also opens the v1 owner methods.
     */
    async preparePeopleWatcherCheck(
      channel: Exclude<Channel, "mailbox"> | undefined,
      peerKey: string | undefined,
    ): Promise<() => boolean> {
      const isOwner = await prepareOwnerClientCheck(channel, peerKey);
      if (channel !== "tunnel" || !peerKey || !params.enabled()) {
        return isOwner;
      }
      const authority = await params.getAuthority();
      return () =>
        isOwner() || (params.enabled() && authority.currentV2Peer(peerKey)?.kind === "owner");
    },
    async ownerDeviceCount(): Promise<number> {
      const owner = await params.getAuthority();
      const { isOwnerDeviceActive } =
        await import("../../../packages/openclaw-id-protocol/src/index.js");
      const trust = owner.current()?.client_trust;
      if (trust) {
        return trust.subjects.find((s) => s.registration.role === "owner")?.devices.length ?? 0;
      }
      const state = owner.current()?.authority;
      return state
        ? Object.values(state.owner_devices).filter((device) =>
            isOwnerDeviceActive(device, Math.floor(Date.now() / 1000)),
          ).length
        : 0;
    },
    async isOwnerClient(
      channel: Exclude<Channel, "mailbox"> | undefined,
      peerKey: string | undefined,
    ): Promise<boolean> {
      return (await prepareOwnerClientCheck(channel, peerKey))();
    },

    async connectionIdentity(
      channel: "local_operator" | "tunnel" | undefined,
      peerKey: string | undefined,
    ): Promise<OpenClawIdConnectionIdentity> {
      if (!params.enabled()) {
        return channel === "local_operator"
          ? { kind: "local", accountEmail: null, accountName: null }
          : { kind: "none" };
      }
      const store = await params.getAuthority();
      const lookup = (key: string) =>
        store.current()?.client_trust ? store.currentV2Peer(key) : store.resolvePeer(key);
      const peer = channel === "tunnel" && peerKey ? await lookup(peerKey) : undefined;
      const record = store.current();
      const profile =
        record?.owner_profile?.sub === record?.discovery.owner_account_id ||
        (channel === "local_operator" && !record?.discovery.owner_account_id)
          ? record?.owner_profile
          : undefined;
      const account = { accountEmail: profile?.email ?? null, accountName: profile?.name ?? null };
      if (channel === "local_operator") {
        return { kind: "local", ...account };
      }
      if (peer?.kind === "owner") {
        const device = Object.values(record?.authority?.owner_devices ?? {}).find((entry) =>
          // SAFETY: peerKey is compared by string equality only; a malformed key matches no certificate.
          entry.cert.body.peer_keys.includes(peerKey as IrohEndpointKey),
        );
        return {
          kind: "owner",
          deviceLabel: device?.cert.body.label ?? null,
          ownerAccountId:
            record?.client_trust?.publicBinding?.accountId ??
            record?.discovery.owner_account_id ??
            null,
          ...account,
        };
      }
      if (peer?.kind === "member") {
        const member = (await store.memberProfiles([peer.accountId]))[peer.accountId];
        const current = peerKey ? await lookup(peerKey) : undefined;
        if (
          !params.enabled() ||
          current?.kind !== "member" ||
          current.accountId !== peer.accountId ||
          current.role !== peer.role
        ) {
          return { kind: "none" };
        }
        return {
          kind: "member",
          role: member?.effectiveRole ?? "unassigned",
          accountId: peer.accountId,
          email: member?.email ?? null,
          displayName: member?.displayName ?? null,
          invitedBy:
            profile && (profile.name || profile.email)
              ? { name: profile.name ?? null, email: profile.email ?? null }
              : null,
        };
      }
      return { kind: "none" };
    },
  };
}
