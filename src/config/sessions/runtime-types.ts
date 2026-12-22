import type { MsgContext } from "../../auto-reply/templating.js";
import type { ChannelRouteRef } from "../../plugin-sdk/channel-route.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import type { GroupKeyResolution, SessionEntry } from "./types.js";

export type RecordInboundSessionMetaParams = {
  /** Explicit producer config; Gateway callers otherwise use the published runtime snapshot. */
  cfg?: OpenClawConfig;
  /** Set false to only patch existing entries; missing sessions stay absent. */
  createIfMissing?: boolean;
  ctx: MsgContext;
  groupResolution?: GroupKeyResolution | null;
  sessionKey: string;
  storePath: string;
  assertCommitAllowed?: () => void;
};

export type UpdateSessionLastRouteParams = Omit<RecordInboundSessionMetaParams, "ctx"> & {
  accountId?: string;
  channel?: string;
  ctx?: MsgContext;
  deliveryContext?: DeliveryContext;
  route?: ChannelRouteRef;
  threadId?: string | number;
  to?: string;
};

export type ReadSessionUpdatedAt = (params: {
  storePath: string;
  sessionKey: string;
}) => number | undefined;
export type RecordSessionMetaFromInbound = (
  params: RecordInboundSessionMetaParams,
) => Promise<SessionEntry | null>;
