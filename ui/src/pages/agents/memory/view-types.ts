import type { AgentMemoryState } from "./memory-panel-state.ts";

export type MemoryWikiPanelProps = ReturnType<AgentMemoryState["view"]>["memoryWikiPanel"] & {
  configOpening?: boolean;
};
