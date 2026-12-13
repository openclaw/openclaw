import type { MsgContext } from "../../auto-reply/templating.js";
import type { ChannelRouteRef } from "../../plugin-sdk/channel-route.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { GroupKeyResolution, SessionEntry } from "./types.js";

/** Exact title owner for a delayed channel metadata write; null represents absence. */
export type ExpectedInboundSessionTitle = {
  sessionId: string;
  lifecycleRevision: string | null;
  label: string | null;
  displayName: string | null;
  topicName: string | null;
};

export type RecordInboundSessionMetaParams = {
  createIfMissing?: boolean;
  expectedTitle?: ExpectedInboundSessionTitle;
  ctx: MsgContext;
  groupResolution?: GroupKeyResolution | null;
  sessionKey: string;
  storePath: string;
  assertCommitAllowed?: () => void;
};

export type UpdateSessionLastRouteParams = Omit<
  RecordInboundSessionMetaParams,
  "ctx" | "expectedTitle"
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
