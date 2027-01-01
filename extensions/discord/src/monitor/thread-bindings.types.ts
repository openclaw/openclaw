import type { SessionBindingBindInput } from "openclaw/plugin-sdk/conversation-runtime";

export type ThreadBindingTargetKind = "subagent" | "acp" | "session";

export type ThreadBindingRecord = {
  accountId: string;
  channelId: string;
  threadId: string;
  targetKind: ThreadBindingTargetKind;
  targetSessionKey: string;
  agentId?: string;
  label?: string;
  webhookId?: string;
  webhookToken?: string;
  boundBy: string;
  boundAt: number;
  lastActivityAt: number;
  idleTimeoutMs?: number;
  maxAgeMs?: number;
  metadata?: Record<string, unknown>;
};

export type ThreadBindingManager = {
  accountId: string;
  isStopping: () => boolean;
  getIdleTimeoutMs: () => number;
  getMaxAgeMs: () => number;
  getByThreadId: (threadId: string) => ThreadBindingRecord | undefined;
  listBySessionKey: (targetSessionKey: string) => ThreadBindingRecord[];
  listBindings: () => ThreadBindingRecord[];
  touchThread: (params: {
    threadId: string;
    at?: number;
    persist?: boolean;
  }) => Promise<ThreadBindingRecord | null>;
  /** @deprecated Use touchThread; removal is pending until published plugins have migrated. */
  touchThreadSync: (
    params: Parameters<ThreadBindingManager["touchThread"]>[0],
  ) => ThreadBindingRecord | null;
  bindTarget: (params: {
    assertCurrent?: () => void;
    requireDurable?: boolean;
    threadId?: string | number;
    channelId?: string;
    createThread?: boolean;
    threadName?: string;
    targetKind: ThreadBindingTargetKind;
    targetSessionKey: string;
    agentId?: string;
    label?: string;
    boundBy?: string;
    introText?: string;
    webhookId?: string;
    webhookToken?: string;
    metadata?: Record<string, unknown>;
    lifetime?: SessionBindingBindInput["lifetime"];
  }) => Promise<ThreadBindingRecord | null>;
  unbindThread: (params: {
    assertCurrent?: () => void;
    requireDurable?: boolean;
    threadId: string;
    expected?: ThreadBindingRecord;
    persist?: boolean;
    reason?: string;
    sendFarewell?: boolean;
    farewellText?: string;
  }) => Promise<ThreadBindingRecord | null>;
  unbindBySessionKey: (params: {
    assertCurrent?: () => void;
    requireDurable?: boolean;
    targetSessionKey: string;
    targetKind?: ThreadBindingTargetKind;
    reason?: string;
    sendFarewell?: boolean;
    farewellText?: string;
  }) => Promise<ThreadBindingRecord[]>;
  notifyUnbound: (
    record: ThreadBindingRecord,
    params: { reason?: string; sendFarewell?: boolean; farewellText?: string },
  ) => void;
  stop: () => Promise<void>;
};

export const THREAD_BINDINGS_SWEEP_INTERVAL_MS = 120_000;
export const DEFAULT_THREAD_BINDING_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_THREAD_BINDING_MAX_AGE_MS = 0;
export const DISCORD_UNKNOWN_CHANNEL_ERROR_CODE = 10_003;
