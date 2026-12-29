import type { CreatedTabOperation, TabAccessEpoch, TabAccessPolicy } from "./tab-access.js";

type Attachment = {
  pending?: ReturnType<CreatedTabOperation["attachDebugger"]>;
  targetId?: string;
  epoch?: TabAccessEpoch;
  retired: boolean;
  closed?: boolean;
};
type DebuggerSession = {
  isCurrent(this: void): boolean;
  attach: CreatedTabOperation["attachDebugger"];
  capture(this: void, tabId: number): () => void;
  requireTab: TabAccessPolicy["requireTab"];
  detach(this: void, tabId: number): Promise<void>;
  retire(this: void): Promise<void>;
};
export type RelayDebugger = {
  attachments: Map<number, Attachment>;
  detachForExtensionNavigation(this: void): Promise<void>;
  nativeDetached(this: void, tabId: number): void;
  detach(this: void, tabId: number): Promise<void>;
  createOwner(this: void, connectionIsCurrent: () => boolean): DebuggerSession;
  detachAll(this: void, inherited?: boolean): Promise<void>;
};
export function createRelayDebugger(params: {
  policy: Pick<TabAccessPolicy, "capture" | "epochIsCurrent" | "retireTabDocument" | "requireTab">;
  requireAutomationAllowed(): Promise<void>;
}): RelayDebugger;
