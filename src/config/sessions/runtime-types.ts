import type { MsgContext } from "../../auto-reply/templating.js";
import type { ChannelRouteRef } from "../../plugin-sdk/channel-route.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { GroupKeyResolution, SessionEntry } from "./types.js";

export type RecordInboundSessionMetaParams = {
  createIfMissing?: boolean;
  ctx: MsgContext;
  groupResolution?: GroupKeyResolution | null;
  sessionKey: string;
  storePath: string;
  assertCommitAllowed?: () => void;
  /** The main DM owner pin kept this session's route; do not project the sender as its origin. */
  keepDeliveryRoute?: boolean;
};

export type UpdateSessionLastRouteParams = Omit<
  RecordInboundSessionMetaParams,
  "ctx" | "keepDeliveryRoute"
> & {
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
