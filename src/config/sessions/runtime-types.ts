import type { MsgContext } from "../../auto-reply/templating.js";
import type { ChannelRouteRef } from "../../plugin-sdk/channel-route.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { GroupKeyResolution, SessionEntry } from "./types.js";

export type RecordInboundSessionMetaParams = {
  createIfMissing?: boolean;
  expectedOccurrence?: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
  ctx: MsgContext;
  groupResolution?: GroupKeyResolution | null;
  sessionKey: string;
  storePath: string;
  assertCommitAllowed?: () => void;
};

export type UpdateSessionLastRouteParams = Omit<
  RecordInboundSessionMetaParams,
  "ctx" | "expectedOccurrence"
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
