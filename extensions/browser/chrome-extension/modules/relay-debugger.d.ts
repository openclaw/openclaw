import type { CreatedTabOperation, TabAccessEpoch, TabAccessPolicy } from "./tab-access.js";

type Attachment = {
  targetId?: string;
  epoch?: TabAccessEpoch;
  retired: boolean;
  closed?: boolean;
};
type DebuggerSession = {
  isCurrent(): boolean;
  attach: CreatedTabOperation["attachDebugger"];
  capture(tabId: number): () => void;
  requireTab: TabAccessPolicy["requireTab"];
  detach(tabId: number): Promise<void>;
  retire(): Promise<void>;
};
export type RelayDebugger = {
  attachments: Map<number, Attachment>;
  detachForExtensionNavigation(): Promise<void>;
  nativeDetached(tabId: number): void;
  detach(tabId: number): Promise<void>;
  createOwner(connectionIsCurrent: () => boolean): DebuggerSession;
  detachAll(inherited?: boolean): Promise<void>;
};
export function createRelayDebugger(params: {
  policy: Pick<TabAccessPolicy, "capture" | "epochIsCurrent" | "retireTabDocument" | "requireTab">;
  requireAutomationAllowed(): Promise<void>;
}): RelayDebugger;
