export type BindingTargetKind = "subagent" | "session";

export type SessionBindingPlacement = "current" | "child";

export type SessionBindingErrorCode =
  | "BINDING_ADAPTER_UNAVAILABLE"
  | "BINDING_CAPABILITY_UNSUPPORTED"
  | "BINDING_CREATE_FAILED";

export type ConversationRef = {
  channel: string;
  accountId: string;
  conversationId: string;
  parentConversationId?: string;
};

export type SessionBindingScope = Pick<ConversationRef, "channel" | "accountId">;

export type SessionBindingRecord = {
  bindingId: string;
  targetSessionKey: string;
  targetKind: BindingTargetKind;
  conversation: ConversationRef;
  status: "active" | "ending" | "ended";
  boundAt: number;
  expiresAt?: number;
  metadata?: Record<string, unknown>;
};

export type SessionBindingInspection =
  | { status: "available"; binding: SessionBindingRecord | null }
  | { status: "unavailable" };

export type SessionBindingLifetime = {
  idleTimeoutMs?: number;
  maxAgeMs?: number;
};

export type SessionBindingBindInput = {
  targetSessionKey: string;
  targetKind: BindingTargetKind;
  conversation: ConversationRef;
  placement?: SessionBindingPlacement;
  metadata?: Record<string, unknown>;
  ttlMs?: number;
  lifetime?: SessionBindingLifetime;
  assertCurrent?: () => void;
};

export type SessionBindingUnbindInput = {
  bindingId?: string;
  targetSessionKey?: string;
  scope?: SessionBindingScope;
  reason: string;
};

export type SessionBindingCapabilities = {
  adapterAvailable: boolean;
  bindSupported: boolean;
  unbindSupported: boolean;
  placements: SessionBindingPlacement[];
  durable?: true;
};

type SessionBindingAdapterCapabilities = {
  placements?: SessionBindingPlacement[];
  durable?: true;
  bindSupported?: boolean;
  unbindSupported?: boolean;
};

/** @deprecated Implement SessionBindingAdapterV2; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
export type SessionBindingAdapter = {
  channel: string;
  accountId: string;
  capabilities?: SessionBindingAdapterCapabilities;
  bind?: (input: SessionBindingBindInput) => Promise<SessionBindingRecord | null>;
  /** @deprecated Use listBySessionAsync; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  listBySession: (targetSessionKey: string) => SessionBindingRecord[];
  /** @deprecated Use resolveByConversationAsync; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  resolveByConversation: (ref: ConversationRef) => SessionBindingRecord | null;
  /** @deprecated Use inspectByConversationAsync; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  inspectByConversation?: (ref: ConversationRef) => SessionBindingRecord | null;
  inspectByConversationAsync?: (ref: ConversationRef) => Promise<SessionBindingRecord | null>;
  resolveByConversationAsync?: (ref: ConversationRef) => Promise<SessionBindingRecord | null>;
  /** @deprecated Use touchAsync; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  touch?: (bindingId: string, at?: number) => void;
  touchAsync?: (bindingId: string, at?: number) => Promise<void>;
  unbind?: (input: SessionBindingUnbindInput) => Promise<SessionBindingRecord[]>;
};

export type SessionBindingSelectionSnapshot = {
  bindings: readonly (SessionBindingRecord | null)[];
  assertCurrent: () => void;
};

export type SessionBindingAdapterV2 = SessionBindingAdapter & {
  version: 2;
  inspectByConversationsAsync: (
    refs: readonly ConversationRef[],
  ) => Promise<SessionBindingSelectionSnapshot>;
  touchAsync: (bindingId: string, at?: number) => Promise<void>;
  assertCurrent: () => void;
  listBySessionAsync: (targetSessionKey: string) => Promise<SessionBindingRecord[]>;
  inspectByConversationAsync: (ref: ConversationRef) => Promise<SessionBindingRecord | null>;
  resolveByConversationAsync: (ref: ConversationRef) => Promise<SessionBindingRecord | null>;
};
