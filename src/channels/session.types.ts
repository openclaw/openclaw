import type { MsgContext } from "../auto-reply/templating.js";
import type { RecordInboundSessionMetaParams } from "../config/sessions/runtime-types.js";
import type { GroupKeyResolution } from "../config/sessions/types.js";
import type { ChannelRouteRef } from "../plugin-sdk/channel-route.js";

export type InboundLastRouteUpdate = {
  sessionKey: string;
  channel: string;
  to: string;
  accountId?: string;
  threadId?: string | number;
  route?: ChannelRouteRef;
  mainDmOwnerPin?: {
    ownerRecipient: string;
    senderRecipient: string;
    onSkip?: (params: { ownerRecipient: string; senderRecipient: string }) => void;
  };
};

export type RecordInboundSession = (params: {
  storePath: string;
  sessionKey: string;
  ctx: MsgContext;
  groupResolution?: GroupKeyResolution | null;
  createIfMissing?: boolean;
  expectedOccurrence?: RecordInboundSessionMetaParams["expectedOccurrence"];
  updateLastRoute?: InboundLastRouteUpdate;
  onRecordError: (err: unknown) => void | Promise<void>;
  trackSessionMetaTask?: (task: Promise<unknown>) => void;
  assertAuthority?: () => void;
}) => Promise<void>;
