import type { MessageReceipt } from "openclaw/plugin-sdk/channel-outbound";
import type { OutboundMediaAccess } from "openclaw/plugin-sdk/media-runtime";
import type { CoreConfig } from "../../types.js";
import { MATRIX_ANNOTATION_RELATION_TYPE, MATRIX_REACTION_EVENT_TYPE } from "../reaction-common.js";
import type {
  DimensionalFileInfo,
  EncryptedFile,
  FileWithThumbnailInfo,
  MessageEventContent,
  TextualMessageEventContent,
  TimedFileInfo,
  VideoFileInfo,
} from "../sdk.js";

export const MsgType = {
  Text: "m.text",
  Image: "m.image",
  Audio: "m.audio",
  Video: "m.video",
  File: "m.file",
  Notice: "m.notice",
} as const;

export const RelationType = {
  Annotation: MATRIX_ANNOTATION_RELATION_TYPE,
  Replace: "m.replace",
  Thread: "m.thread",
} as const;

export const EventType = {
  Direct: "m.direct",
  Reaction: MATRIX_REACTION_EVENT_TYPE,
  RoomMessage: "m.room.message",
} as const;

export const MATRIX_OPENCLAW_FINALIZED_PREVIEW_KEY = "com.openclaw.finalized_preview" as const;
export const MATRIX_MISSING_ATTACHMENT_ERROR =
  "File not found. Send a working link or attach the file directly.";
export const MATRIX_MISSING_ATTACHMENT_NOTICE = `[${MATRIX_MISSING_ATTACHMENT_ERROR}]`;

export type MatrixDirectAccountData = Record<string, string[]>;

type MatrixReplyRelation = {
  "m.in_reply_to": { event_id: string };
};

type MatrixThreadRelation = {
  rel_type: typeof RelationType.Thread;
  event_id: string;
  is_falling_back?: boolean;
  "m.in_reply_to"?: { event_id: string };
};

export type MatrixRelation = MatrixReplyRelation | MatrixThreadRelation;

type MatrixReplyMeta = {
  "m.relates_to"?: MatrixRelation;
};

type MatrixMediaInfo = FileWithThumbnailInfo | DimensionalFileInfo | TimedFileInfo | VideoFileInfo;

export type MatrixTextContent = TextualMessageEventContent & MatrixReplyMeta;

export type MatrixMediaContent = MessageEventContent &
  MatrixReplyMeta & {
    info?: MatrixMediaInfo;
    url?: string;
    file?: EncryptedFile;
    filename?: string;
    "org.matrix.msc3245.voice"?: Record<string, never>;
    "org.matrix.msc1767.audio"?: { duration: number };
  };

export type MatrixOutboundContent = MatrixTextContent | MatrixMediaContent;

export type MatrixSendResult = {
  messageId: string;
  roomId: string;
  primaryMessageId?: string;
  receipt: MessageReceipt;
  content: string;
};

export type MatrixSendOpts = {
  cfg: CoreConfig;
  client?: import("../sdk.js").MatrixClient;
  mediaUrl?: string;
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  accountId?: string;
  replyToId?: string;
  fallbackReplyToId?: string;
  threadId?: string | number | null;
  timeoutMs?: number;
  deliveryQueueId?: string;
  deliveryPartIndex?: number;
  deliveryPartCount?: number;
  partialDelivery?: "missing-attachment";
  onPlatformSendDispatch?: () => Promise<void>;
  assertDirectAdapterHandoff?: () => void;
  signal?: AbortSignal;
  extraContent?: MatrixExtraContentFields;
  audioAsVoice?: boolean;
  onDeliveryResult?: (result: MatrixSendResult) => Promise<void> | void;
};

export type MatrixMediaMsgType =
  | typeof MsgType.Image
  | typeof MsgType.Audio
  | typeof MsgType.Video
  | typeof MsgType.File;

export type MatrixTextMsgType = typeof MsgType.Text | typeof MsgType.Notice;

export type MatrixFormattedContent = MessageEventContent & {
  format?: string;
  formatted_body?: string;
};

export type MatrixExtraContentFields = Record<string, unknown>;

export const MSC4357_LIVE_KEY = "org.matrix.msc4357.live" as const;
