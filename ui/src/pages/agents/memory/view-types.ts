import type { AgentMemoryState } from "./memory-panel-state.ts";

export type WikiProps = ReturnType<AgentMemoryState["view"]> & {
  configOpening: boolean;
};
