import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ChannelsPairingListResult, ChannelsStatusSnapshot } from "../../api/types.ts";
import type { SettingsDrafts } from "../config/settings-drafts.ts";

export type ChannelGatewayClient = Pick<GatewayBrowserClient, "request">;

export type ChannelRead = {
  readonly completion: Promise<string | null>;
};

export type ChannelConfigEdit = { path: Array<string | number>; value: unknown };
export type ChannelConfigBase = { path: Array<string | number>; value: unknown };

export type ReefReview = {
  id: string;
  direction: "inbound" | "outbound";
  peer: string;
  reason: string;
};

export type ChannelsState = {
  reefFriendsAvailable?: boolean;
  canDeclineReef?: boolean;
  reefReviews?: ReefReview[];
  configEdits: SettingsDrafts<readonly ChannelConfigEdit[]>["edits"];
  configEditBases: SettingsDrafts<readonly ChannelConfigBase[]>["bases"];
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
