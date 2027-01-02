import type { CommandTurnKind } from "../../auto-reply/command-turn-context.js";
import type {
  GetReplyOptions,
  TurnAdoptionLifecycle,
} from "../../auto-reply/get-reply-options.types.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type {
  DispatchFromConfigResult,
  DispatchReplyFromConfig,
} from "../../auto-reply/reply/dispatch-from-config.types.js";
import type {
  GetReplyFromConfig,
  InternalGetReplyOptions,
} from "../../auto-reply/reply/get-reply.types.js";
import type {
  HistoryEntry,
  HistoryEntryRecording,
  HistoryMediaEntry,
} from "../../auto-reply/reply/history.types.js";
import type { DispatchReplyWithBufferedBlockDispatcher } from "../../auto-reply/reply/provider-dispatcher.types.js";
import type {
  ReplyDispatchRuntimeInfo,
  ReplyDispatcherWithTypingOptions,
} from "../../auto-reply/reply/reply-dispatcher.types.js";
import type {
  FinalizedMsgContext,
  InboundSourceModality,
  MsgContext,
  SupplementalContextFacts,
} from "../../auto-reply/templating.js";
import type { GroupKeyResolution } from "../../config/sessions/types.js";
import type { DmScope } from "../../config/types.base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  DeliverOutboundPayloadsParams,
  DurableFinalDeliveryRequirements,
} from "../../infra/outbound/deliver.js";
import type { OutboundPayloadPlan } from "../../infra/outbound/reply-payload-parts.js";
import type { MediaFact } from "../../media/media-facts.js";
import type { PluginCommandReplyOptions } from "../../plugins/plugin-command-dispatch-contract.js";
import type { ChatType } from "../chat-type.js";
import type { InboundEventKind } from "../inbound-event/kind.js";
import type { CreateChannelReplyPipelineParams } from "../message/reply-pipeline.js";
import type { InboundLastRouteUpdate, RecordInboundSession } from "../session.types.js";
import type { ChannelBotLoopProtectionFacts } from "./bot-loop-protection.js";
import type { ChannelDeliveryOutcome, ChannelDeliveryResult } from "./delivery-outcome.js";

export type { SupplementalContextFacts } from "../../auto-reply/templating.js";

export type ChannelTurnAdmission =
  | { kind: "dispatch"; reason?: string }
  | { kind: "observeOnly"; reason: string }
  | { kind: "handled"; reason: string }
  | { kind: "drop"; reason: string; recordHistory?: boolean };

export type ChannelEventClass = {
  kind: "message" | "command" | "interaction" | "reaction" | "lifecycle" | "unknown";
  canStartAgentTurn: boolean;
  requiresImmediateAck?: boolean;
};

export type NormalizedTurnInput = {
  id: string;
  timestamp?: number;
  rawText: string;
  textForAgent?: string;
  textForCommands?: string;
  raw?: unknown;
};

export type SenderFacts = {
  id?: string;
  aliases?: string[];
  name?: string;
  username?: string;
  tag?: string;
  roles?: string[];
  isBot?: boolean;
  isSelf?: boolean;
  displayLabel?: string;
};

export type ConversationFacts = {
  kind: ChatType;
  id: string;
  label?: string;
  spaceId?: string;
  parentId?: string;
  threadId?: string;
  nativeChannelId?: string;
  avatar?: string;
  routePeer?: {
    kind: ChatType;
    id: string;
  };
};

export type RouteFacts = {
  agentId: string;
  dmScope?: DmScope;
  accountId?: string;
  routeSessionKey: string;
  dispatchSessionKey?: string;
  persistedSessionKey?: string;
  parentSessionKey?: string;
  modelParentSessionKey?: string;
  mainSessionKey?: string;
  createIfMissing?: boolean;
};

export type ReplyPlanFacts = {
  to: string;
  originatingTo?: string;
  nativeChannelId?: string;
  replyTarget?: string;
  deliveryTarget?: string;
  replyToId?: string;
  replyToIdFull?: string;
  messageThreadId?: string | number;
  threadParentId?: string;
  sourceReplyDeliveryMode?: "thread" | "reply" | "channel" | "direct" | "none";
};

export type MessageFacts = {
  inboundEventKind?: InboundEventKind;
  body?: string;
  rawBody: string;
  bodyForAgent?: string;
  commandBody?: string;
  envelopeFrom?: string;
  senderLabel?: string;
  preview?: string;
  inboundHistory?: HistoryEntry[];
  sourceModality?: InboundSourceModality;
};

export type CommandFacts = {
  kind: CommandTurnKind;
  body?: string;
  name?: string;
  authorized?: boolean;
};

export type InboundMediaFacts = Omit<MediaFact, "staged" | "workspaceDir">;

type MaybePromise<T> = T | Promise<T>;

export type PreflightFacts = {
  admission?: ChannelTurnAdmission;
  command?: CommandFacts;
  message?: Partial<MessageFacts>;
  media?:
    | readonly InboundMediaFacts[]
    | (() => MaybePromise<
        readonly InboundMediaFacts[] | readonly HistoryMediaEntry[] | null | undefined
      >);
  supplemental?: SupplementalContextFacts;
  history?: ChannelTurnDroppedHistoryOptions;
};

export type ChannelDeliveryInfo = ReplyDispatchRuntimeInfo;

type ChannelCoreManagedDeliveryInfo = Omit<
  ChannelDeliveryInfo,
  | "assertPlatformSendAuthorized"
  | "bindPendingFinalDelivery"
  | "onPlatformSendDispatch"
  | "onPlatformSendRejected"
>;

type ChannelProviderOwnedDeliveryInfo = ChannelDeliveryInfo & {
  assertPlatformSendAuthorized: () => void;
  onPlatformSendDispatch: () => Promise<void>;
};

export type { ChannelDeliveryOutcome, ChannelDeliveryResult } from "./delivery-outcome.js";

export type ChannelTurnDurableDeliveryOptions = Pick<
  DeliverOutboundPayloadsParams,
  "deps" | "formatting" | "identity" | "mediaAccess" | "replyToMode" | "silent" | "threadId"
> & {
  prepareRuntimeHandoff?: (cfg: OpenClawConfig) => OpenClawConfig;
  to?: string | null;
  replyToId?: string | null;
  requiredCapabilities?: DurableFinalDeliveryRequirements;
  /**
   * @deprecated Ignored. Core marks every durable final itself; an ordinary final text is
   * resent once after an unconfirmed send on every channel that cannot reconcile it.
   */
  retryAmbiguousFinalText?: true;
};

type ChannelDeliveryAdapterBase = {
  preparePayload?: (
    payload: ReplyPayload,
    info: ChannelDeliveryInfo,
  ) => MaybePromise<ReplyPayload | null>;
  onDelivered?: (
    payload: ReplyPayload,
    info: ChannelDeliveryInfo,
    result: ChannelDeliveryResult | void,
  ) => Promise<void> | void;
  /** Close a preview left without a matching reply. Return only an unreported visible send. */
  finalizePreview?: () => MaybePromise<ChannelDeliveryOutcome | undefined>;
  observeMessageSent?: true;
  onError?: (err: unknown, info: { kind: string }) => void;
};

export type ChannelCoreManagedTurnDeliveryAdapter = ChannelDeliveryAdapterBase & {
  deliver: (
    payload: ReplyPayload,
    info: ChannelCoreManagedDeliveryInfo,
  ) => Promise<ChannelDeliveryResult | void>;
  deliverPrepared?: (
    plan: OutboundPayloadPlan,
    info: ChannelCoreManagedDeliveryInfo,
  ) => Promise<ChannelDeliveryResult | void>;
  durable?:
    | false
    | ChannelTurnDurableDeliveryOptions
    | ((
        payload: ReplyPayload,
        info: ChannelDeliveryInfo,
      ) =>
        | false
        | ChannelTurnDurableDeliveryOptions
        | Promise<false | ChannelTurnDurableDeliveryOptions>);
};

export type ChannelEventDeliveryAdapter = ChannelCoreManagedTurnDeliveryAdapter;

export type ChannelProviderOwnedMessageSendingDeliveryAdapter = ChannelDeliveryAdapterBase & {
  deliverWithProviderMessageSending: (
    payload: ReplyPayload,
    info: ChannelProviderOwnedDeliveryInfo,
  ) => Promise<ChannelDeliveryResult | void>;
  deliverPreparedWithProviderMessageSending?: (
    plan: OutboundPayloadPlan,
    info: ChannelProviderOwnedDeliveryInfo,
  ) => Promise<ChannelDeliveryResult | void>;
  deliver?: never;
  deliverPrepared?: never;
  durable?: never;
};

export type ChannelTurnDeliveryAdapter =
  | (ChannelCoreManagedTurnDeliveryAdapter & {
      deliverWithProviderMessageSending?: never;
      deliverPreparedWithProviderMessageSending?: never;
    })
  | ChannelProviderOwnedMessageSendingDeliveryAdapter;

export type ChannelTurnRecordOptions = {
  sessionKey?: string;
  groupResolution?: GroupKeyResolution | null;
  createIfMissing?: boolean;
  updateLastRoute?: InboundLastRouteUpdate;
  onRecordError?: (err: unknown) => void;
  trackSessionMetaTask?: (task: Promise<unknown>) => void;
};

export type ChannelTurnHistoryFinalizeOptions = {
  capturedEntries?: readonly HistoryEntryRecording[];
  isGroup?: boolean;
  historyKey?: string;
  historyMap?: Map<string, HistoryEntry[]>;
  limit?: number;
};

export type ChannelTurnDroppedHistoryOptions = {
  key: string;
  limit: number;
  historyMap: Map<string, HistoryEntry[]>;
  recordOnDrop?: boolean;
  mediaLimit?: number;
  shouldRecord?: () => boolean;
};

type ChannelTurnContext = {
  channel: string;
  accountId?: string;
  routeSessionKey: string;
  storePath: string;
  ctxPayload: FinalizedMsgContext;
  recordInboundSession: RecordInboundSession;
  assertAuthority?: () => void;
  afterRecord?: () => void | Promise<void>;
  record?: ChannelTurnRecordOptions;
  history?: ChannelTurnHistoryFinalizeOptions;
  admission?: Extract<ChannelTurnAdmission, { kind: "dispatch" | "observeOnly" }>;
  botLoopProtection?: ChannelBotLoopProtectionFacts;
  outboundEchoSourceId?: string;
  log?: (event: ChannelTurnLogEvent) => void;
  messageId?: string;
};

export type AssembledChannelTurn = ChannelTurnContext & {
  cfg: OpenClawConfig;
  agentId: string;
  dispatchReplyWithBufferedBlockDispatcher: DispatchReplyWithBufferedBlockDispatcher;
  delivery: ChannelEventDeliveryAdapter;
  replyPipeline?: Omit<
    CreateChannelReplyPipelineParams,
    "cfg" | "agentId" | "channel" | "accountId"
  >;
  dispatcherOptions?: Omit<
    ReplyDispatcherWithTypingOptions,
    "deliver" | "deliverPrepared" | "onError"
  >;
  toolsAllow?: string[];
  replyOptions?: Omit<GetReplyOptions, "onBlockReply" | "onPreparedBlockReply"> &
    Pick<InternalGetReplyOptions, "onSessionPrepared"> &
    PluginCommandReplyOptions;
  replyResolver?: GetReplyFromConfig;
  dispatchReplyFromConfig?: DispatchReplyFromConfig;
  sessionInitRetry?: {
    delaysMs: readonly number[];
    signal?: AbortSignal;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  };
  turnAdoptionLifecycle?: TurnAdoptionLifecycle;
};

type PreparedChannelTurnDispatchLifecycle = {
  turnAdoptionLifecycle: TurnAdoptionLifecycle | undefined;
  onDispatchSkipped: (
    reason: "botLoopProtection" | "observeOnly" | "outboundEcho",
  ) => void | Promise<void>;
};

export type PreparedChannelTurn<TDispatchResult = DispatchFromConfigResult> = ChannelTurnContext & {
  onPreDispatchFailure?: (err: unknown) => void | Promise<void>;
  runDispatch: () => Promise<TDispatchResult>;
  runDispatchLifecycle?: PreparedChannelTurnDispatchLifecycle;
  observeOnlyDispatchResult?: TDispatchResult;
};

type RoutedChannelTurn<T> = Omit<T, "routeSessionKey" | "storePath" | "recordInboundSession"> & {
  route: {
    agentId: string;
    dmScope?: DmScope;
    sessionKey: string;
  };
};

type InboundPreparedChannelTurn<TDispatchResult = DispatchFromConfigResult> =
  PreparedChannelTurn<TDispatchResult> & {
    runDispatchLifecycle: PreparedChannelTurnDispatchLifecycle;
  };

export type ChannelTurnPlan<
  TDelivery extends ChannelTurnDeliveryAdapter = ChannelCoreManagedTurnDeliveryAdapter,
> = RoutedChannelTurn<
  Omit<
    AssembledChannelTurn,
    "agentId" | "delivery" | "dispatchReplyWithBufferedBlockDispatcher"
  > & {
    delivery: TDelivery;
  }
>;

export type ChannelTurnResolved<
  TDispatchResult = DispatchFromConfigResult,
  TDelivery extends ChannelTurnDeliveryAdapter = ChannelCoreManagedTurnDeliveryAdapter,
> =
  | ChannelTurnPlan<TDelivery>
  | (RoutedChannelTurn<InboundPreparedChannelTurn<TDispatchResult>> & {
      cfg: OpenClawConfig;
    })
  | AssembledChannelTurn
  | InboundPreparedChannelTurn<TDispatchResult>;

export type ChannelTurnLogEvent = {
  stage:
    | "ingest"
    | "classify"
    | "preflight"
    | "resolve"
    | "authorize"
    | "assemble"
    | "record"
    | "dispatch"
    | "finalize";
  event: "start" | "done" | "drop" | "handled" | "error" | "warning";
  channel: string;
  accountId?: string;
  messageId?: string;
  sessionKey?: string;
  admission?: ChannelTurnAdmission["kind"];
  reason?: string;
  error?: unknown;
};

export type ChannelTurnResult<TDispatchResult = DispatchFromConfigResult> =
  | DispatchedChannelTurnResult<TDispatchResult>
  | {
      admission: ChannelTurnAdmission;
      dispatched: false;
      ctxPayload?: MsgContext;
      routeSessionKey?: string;
    };

export type DispatchedChannelTurnResult<TDispatchResult = DispatchFromConfigResult> = {
  admission: Extract<ChannelTurnAdmission, { kind: "dispatch" | "observeOnly" }>;
  dispatched: true;
  ctxPayload: MsgContext;
  routeSessionKey: string;
  dispatchResult: TDispatchResult;
};

export type RunChannelTurnParams<
  TRaw,
  TDispatchResult = DispatchFromConfigResult,
  TDelivery extends ChannelTurnDeliveryAdapter = ChannelCoreManagedTurnDeliveryAdapter,
> = {
  channel: string;
  accountId?: string;
  raw: TRaw;
  adapter: {
    ingest: (raw: TRaw) => MaybePromise<NormalizedTurnInput | null>;
    classify?: (input: NormalizedTurnInput) => MaybePromise<ChannelEventClass>;
    preflight?: (
      input: NormalizedTurnInput,
      eventClass: ChannelEventClass,
    ) => MaybePromise<PreflightFacts | ChannelTurnAdmission | null | undefined>;
    resolveTurn: (
      input: NormalizedTurnInput,
      eventClass: ChannelEventClass,
      preflight: PreflightFacts,
    ) => MaybePromise<ChannelTurnResolved<TDispatchResult, TDelivery>>;
    onFinalize?: (result: ChannelTurnResult<TDispatchResult>) => Promise<void> | void;
  };
  log?: (event: ChannelTurnLogEvent) => void;
  turnAdoptionLifecycle?: TurnAdoptionLifecycle;
};
