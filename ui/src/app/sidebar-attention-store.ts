import { createChangeListeners } from "../../../src/shared/listeners.js";
import type { SidebarAttentionDismissal } from "../components/sidebar-attention-dismissals.ts";
import type { SidebarInboxEntry } from "../components/sidebar-attention-entries.ts";
import type { AgentCapability } from "../lib/agents/index.ts";
import type { ChannelCapability, createChannelCapability } from "../lib/channels/index.ts";
import type { AgentSelectionCapability } from "./agent-selection.ts";
import type { ApplicationConfigCapability } from "./config.ts";
import type { ConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import type { ApplicationGateway } from "./gateway.ts";
import type { MentionsCapability } from "./mentions.ts";
import type { ApplicationOverlays } from "./overlays-types.ts";

export type SidebarAttentionStoreSources = {
  gateway: ApplicationGateway;
  acquireChannels?: (create: typeof createChannelCapability) => ChannelCapability;
  config: Pick<ApplicationConfigCapability, "current" | "subscribe">;
  agentSelection: AgentSelectionCapability;
  agents: AgentCapability;
  overlays: ApplicationOverlays;
  connectionBootstrap?: ConnectionBootstrapCoordinator;
};

export type AutomationObserver = "route" | "inbox";

export type SidebarAttentionStoreOwner = {
  readonly entries: readonly SidebarInboxEntry[];
  readonly reefReviews: ChannelCapability["state"]["reefReviews"];
  readonly hasFailedAutomation: boolean;
  observeAutomations(source?: AutomationObserver): () => void;
  readonly mentions: MentionsCapability;
  dismiss(dismissal: SidebarAttentionDismissal): void;
  isAutomationResultRead(jobId: string, atMs: number): boolean;
  markAutomationResultRead(jobId: string, atMs: number): void;
  syncDismissals(): void;
  refreshOpenClawId(): void;
  dispose(): void;
};

type SidebarAttentionStoreOwnerConstructor = new (
  sources: SidebarAttentionStoreSources,
  onChange: () => void,
  observeAutomations: boolean,
) => SidebarAttentionStoreOwner;

export type SidebarAttentionStore = ReturnType<typeof createSidebarAttentionStore>;

export function createSidebarAttentionStore(sources: SidebarAttentionStoreSources) {
  const listeners = createChangeListeners();
  let owner: SidebarAttentionStoreOwner | null = null;
  const stopGateway = sources.gateway.subscribe(() => owner?.syncDismissals());
  return {
    get entries() {
      return owner?.entries ?? [];
    },
    get reefReviews() {
      return owner?.reefReviews;
    },
    get hasFailedAutomation() {
      return owner?.hasFailedAutomation ?? false;
    },
    observeAutomations(source?: AutomationObserver) {
      return owner?.observeAutomations(source);
    },
    activate(Owner: SidebarAttentionStoreOwnerConstructor, observeAutomations = true) {
      if (!owner) {
        const current = new Owner(
          sources,
          () => {
            if (owner) {
              listeners.publish();
            }
          },
          observeAutomations,
        );
        owner = current;
        current.syncDismissals();
        return current.mentions;
      }
      return owner.mentions;
    },
    refreshOpenClawId() {
      owner?.refreshOpenClawId();
    },
    dismiss(dismissal: SidebarAttentionDismissal) {
      owner?.dismiss(dismissal);
    },
    isAutomationResultRead(jobId: string, atMs: number) {
      return owner?.isAutomationResultRead(jobId, atMs) ?? true;
    },
    markAutomationResultRead(jobId: string, atMs: number) {
      owner?.markAutomationResultRead(jobId, atMs);
    },
    subscribe: listeners.subscribe,
    dispose() {
      stopGateway();
      owner?.dispose();
      owner = null;
      listeners.clear();
    },
  };
}
