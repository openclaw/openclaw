import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ChannelsPairingListResult, ChannelsStatusSnapshot } from "../../api/types.ts";
import type { SettingsDrafts } from "../config/settings-drafts.ts";

export type ChannelGatewayClient = Pick<GatewayBrowserClient, "request">;

/** One admitted read; retirement settles even when the transport never responds. */
export type ChannelRead = {
  readonly completion: Promise<string | null>;
};

export type ChannelConfigEdit = { path: Array<string | number>; value: unknown };
/** The saved value at an edited path when the edit was made; Save compares it with the file. */
export type ChannelConfigBase = { path: Array<string | number>; value: unknown };

export type ChannelsState = {
  /** Unsaved form edits per channel. They stay out of the shared config draft, so
      nothing can autosave them and another page's write cannot carry them along. */
  configEdits: SettingsDrafts<readonly ChannelConfigEdit[]>["edits"];
  /** What each edited path held when first edited, per channel. */
  configEditBases: SettingsDrafts<readonly ChannelConfigBase[]>["bases"];
  /** The Gateway those edits were made against. */
  configEditsScope: number | null;
  client: ChannelGatewayClient | null;
  connected: boolean;
  channelsLoading: boolean;
  channelsLoadingProbe?: boolean | null;
  channelsRefreshSeq?: number;
  channelsSnapshot: ChannelsStatusSnapshot | null;
  channelsRead: ChannelRead | null;
  channelsError: string | null;
  channelsLastSuccess: number | null;
  pairingLoading: boolean;
  pairingRefreshSeq: number;
  pairingSnapshot: ChannelsPairingListResult | null;
  pairingRead: ChannelRead | null;
  /** Admitted mutation failure; read failures belong to their completion receipt. */
  pairingError: string | null;
  pairingLastSuccess: number | null;
  pairingBusy: { requestId: string; action: "approve" | "dismiss" } | null;
  whatsappLoginMessage: string | null;
  whatsappLoginExpired: boolean;
  whatsappLoginQrDataUrl: string | null;
  whatsappLoginSessionKey: string | null;
  whatsappLoginConnected: boolean | null;
  whatsappBusy: boolean;
};
