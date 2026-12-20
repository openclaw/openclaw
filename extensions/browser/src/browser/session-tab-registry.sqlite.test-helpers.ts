import type { SessionEntryCurrentPreparation } from "openclaw/plugin-sdk/plugin-state-runtime";
import type { BrowserSessionTabAuthority } from "../browser-runtime-state.js";
import type { BrowserTabOwnership } from "./client.types.js";
import type { ResolvedBrowserConfig } from "./config.js";
import type { BrowserSessionTabRoute } from "./session-tab-route.js";

type TabIdentity = {
  sessionKey?: string;
  targetId?: string;
  route?: BrowserSessionTabRoute;
  profile?: string;
  profileAliases?: Array<string | undefined>;
  ownership?: BrowserTabOwnership;
  aliases?: Array<string | undefined>;
};

export type DurableRecord = {
  version: 1;
  sessionKey: string;
  nativeTargetId: string;
  profile: string;
  profileAliases?: string[];
  profileFingerprint: string;
  browserInstanceFingerprint: string;
  interactionTargetKind: "native" | "opaque";
  trackedAt: number;
  lastUsedAt: number;
  cleanupRequestedAt?: number;
  cleanupAttemptToken?: string;
  cleanupKind?: "lifecycle" | "sweep";
};

type DurableTab = DurableRecord & { kind: "durable"; storageKey: string };

export type CloseTab = (tab: {
  targetId: string;
  nativeTargetId?: string;
  baseUrl?: string;
  profile?: string;
}) => Promise<void>;

type CleanupParams = SessionEntryCurrentPreparation & {
  isCurrent?: () => boolean;
  closeTab?: CloseTab;
  getResolvedBrowserConfig?: () => ResolvedBrowserConfig | null;
  onWarn?: (message: string) => void;
};

export type RegistryModule = {
  filterTrackedSessionBrowserTabs<T extends { targetId: string; tabId?: string }>(
    params: Pick<TabIdentity, "sessionKey" | "route" | "profile"> & {
      tabs: readonly T[];
      authority?: BrowserSessionTabAuthority;
    },
  ): Promise<T[]>;
  trackSessionBrowserTab(params: TabIdentity & { now?: number }): Promise<DurableTab | undefined>;
  touchSessionBrowserTab(params: TabIdentity & { now?: number }): Promise<void>;
  untrackSessionBrowserTab(params: TabIdentity): Promise<void>;
  latestSessionBrowserTab(
    params: Pick<TabIdentity, "sessionKey" | "route" | "profile">,
  ): Promise<{ targetId: string; stableTabId?: string } | undefined>;
  selectedSessionBrowserTab(
    params: Pick<TabIdentity, "sessionKey" | "route" | "profile">,
  ): string | undefined;
  selectSessionBrowserTab(
    params: Pick<TabIdentity, "sessionKey" | "route" | "profile"> & { targetId: string },
  ): void;
  clearSessionBrowserTabSelection(
    params: Pick<TabIdentity, "sessionKey" | "route" | "profile">,
  ): void;
  adoptSessionBrowserTabReplacement(
    params: Pick<TabIdentity, "sessionKey" | "route" | "profile"> & {
      targetId: string;
      replacementTargetId: string;
    },
  ): void;
  closeTrackedBrowserTabsForSessions(
    params: CleanupParams & { sessionKeys: Array<string | undefined>; now?: number },
  ): Promise<number>;
  sweepTrackedBrowserTabs(
    params: CleanupParams & {
      now?: number;
      idleMs?: number;
      maxTabsPerSession?: number;
      ordinaryCleanup?: boolean;
      sessionFilter?: (sessionKey: string) => boolean;
    },
  ): Promise<number>;
};

export const durableOwnership = (
  nativeTargetId: string,
  profileFingerprint = "test-profile-fingerprint",
  browserInstanceFingerprint = "test-browser-instance-fingerprint",
): Extract<BrowserTabOwnership, { status: "durable" }> => ({
  status: "durable",
  nativeTargetId,
  profileFingerprint,
  browserInstanceFingerprint,
});
