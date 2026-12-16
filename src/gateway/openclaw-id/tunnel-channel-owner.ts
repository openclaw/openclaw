import type { Bytes } from "../../../packages/openclaw-id-protocol/src/bytes.js";
import type { BrowserChannelStart, BrowserChannelAdmission } from "./live-authority.js";
import type { TunnelChannelRequest, TunnelChannelReply } from "./tunnel-ipc.js";
import type { OpenClawIdTunnelPrincipal } from "./tunnel-principal.js";

type Challenge = { challenge: Bytes; finish(response: Bytes): Promise<BrowserChannelAdmission> };
export type BrowserChannelOwner = (start: BrowserChannelStart) => Promise<Challenge | null>;
type Entry = {
  peerKey: string;
  challenge?: Challenge;
  admission?: {
    isCurrent: BrowserChannelAdmission["isCurrent"];
    principal: OpenClawIdTunnelPrincipal;
  };
};

export function createTunnelChannelOwner(
  answer: BrowserChannelOwner,
  send: (reply: TunnelChannelReply) => void,
) {
  const channels = new Map<number, Entry>();
  async function receive(message: TunnelChannelRequest) {
    const { id } = message;
    if (message.type === "channel-cancel") {
      channels.delete(id);
      return;
    }
    const existing = channels.get(id);
    function refuse() {
      channels.delete(id);
      send({ type: "channel-refused", id });
    }
    if (message.type === "channel-hello") {
      const { clientKey, serverKey, channelBinding, hello } = message;
      const entry: Entry = { peerKey: clientKey };
      try {
        if (existing) {
          return refuse();
        }
        channels.set(id, entry);
        const plan = await answer({ clientKey, serverKey, channelBinding, hello });
        if (channels.get(id) !== entry) {
          return;
        }
        if (!plan) {
          return refuse();
        }
        entry.challenge = plan;
        send({ type: "channel-challenge", id, challenge: plan.challenge });
      } catch {
        if (channels.get(id) === entry) {
          refuse();
        }
      } finally {
        channelBinding.fill(0);
      }
      return;
    }
    const plan = existing?.challenge;
    if (!existing || !plan) {
      return refuse();
    }
    delete existing.challenge;
    try {
      const { receipt, grant, isCurrent } = await plan.finish(message.response);
      if (channels.get(id) !== existing) {
        return;
      }
      if (!isCurrent()) {
        return refuse();
      }
      const { clawId, generation, grantId } = grant;
      existing.admission = {
        isCurrent,
        principal: {
          kind: "owner",
          peerKey: existing.peerKey,
          authority: { v: 2, clawId, generation, grantId },
        },
      };
      send({ type: "channel-accepted", id, receipt });
    } catch {
      if (channels.get(id) === existing) {
        refuse();
      }
    }
  }
  return {
    receive,
    clear: () => channels.clear(),
    resolve(id: number, peerKey: string): OpenClawIdTunnelPrincipal | undefined {
      const entry = channels.get(id);
      if (!entry || entry.peerKey !== peerKey || !entry.admission) {
        return undefined;
      }
      if (!entry.admission.isCurrent()) {
        channels.delete(id);
        return undefined;
      }
      return entry.admission.principal;
    },
  };
}
