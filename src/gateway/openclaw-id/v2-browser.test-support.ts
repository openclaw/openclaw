import { EventEmitter } from "node:events";
import type { IncomingMessage, Server } from "node:http";
import { vi } from "vitest";
import { markGatewayIngressTransport } from "../ingress-attribution.js";
import { createTunnelChannelOwner } from "./tunnel-channel-owner.js";
import {
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
} from "./tunnel-principal.js";

const PEER_HEADER = "x-test-openclaw-id-peer";
const CHANNEL_ID = 1;

/** One v2 browser on a real channel owner, with requests marked as tunnel ingress. */
export function createV2Browser(
  serverPrototype: Pick<Server, "emit">,
  member?: { accountId: string; memberRole: string },
  peer = "ab",
) {
  const peerKey = `iroh:${peer.repeat(32)}` as const;
  const lineage = { v: 2 as const, clawId: "studio", generation: "g1" };
  const state: { grantId: string | undefined } = { grantId: "owner-1" };
  let channel: ReturnType<typeof createTunnelChannelOwner> | undefined;
  const emit = vi.spyOn(serverPrototype, "emit");
  const outer = emit.getMockImplementation();
  emit.mockImplementation(function (this: Server, event: string | symbol, ...args: unknown[]) {
    if (event === "upgrade" || event === "request") {
      const req = args[0] as IncomingMessage;
      if (req.headers?.[PEER_HEADER] === peerKey) {
        delete req.headers[PEER_HEADER];
        markGatewayIngressTransport(req, {
          kind: "openclaw-id-tunnel",
          peerKey,
          resolveChannel: () => channel?.resolve(CHANNEL_ID, peerKey),
          clientIp: "fd7a:115c:a1e0::1",
        });
      }
    }
    return outer
      ? outer.call(this, event, ...args)
      : EventEmitter.prototype.emit.call(this, event, ...args);
  });
  return {
    peerKey,
    lineage,
    state,
    headers: { [PEER_HEADER]: peerKey },
    /** Mirrors production: v2 browsers are absent from the listing lookup. */
    publishGrants() {
      setOpenClawIdMemberAccountLookup(
        (accountId) => state.grantId !== undefined && accountId === member?.accountId,
      );
      setOpenClawIdTunnelPrincipalLookup(
        () => undefined,
        undefined,
        (recorded) =>
          recorded.peerKey === peerKey &&
          recorded.kind === (member ? "member" : "owner") &&
          state.grantId
            ? { ...lineage, grantId: state.grantId }
            : undefined,
      );
    },
    async open() {
      const next = createTunnelChannelOwner(
        async () => ({
          challenge: new Uint8Array(4659),
          finish: async () => ({
            receipt: new Uint8Array(4627),
            isCurrent: () => state.grantId === "owner-1",
            grant: {
              ...lineage,
              grantId: "owner-1",
              scopeDigest: "scope",
              bindingDigest: "binding",
              ...(member
                ? { role: "member", ...member }
                : { role: "owner", accountId: "acct_owner" }),
            },
          }),
        }),
        vi.fn(),
      );
      await next.receive({
        type: "channel-hello",
        id: CHANNEL_ID,
        clientKey: peerKey,
        serverKey: `iroh:${"cd".repeat(32)}`,
        channelBinding: new Uint8Array(32),
        hello: new Uint8Array(32),
      });
      await next.receive({
        type: "channel-response",
        id: CHANNEL_ID,
        response: new Uint8Array(4691),
      });
      channel = next;
    },
    async close() {
      await channel?.receive({ type: "channel-cancel", id: CHANNEL_ID });
      channel = undefined;
    },
    restore() {
      setOpenClawIdTunnelPrincipalLookup(undefined);
      setOpenClawIdMemberAccountLookup(undefined);
      emit.mockRestore();
    },
  };
}
