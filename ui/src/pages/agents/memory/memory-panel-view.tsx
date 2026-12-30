import { createMemo } from "solid-js";
import type { AgentMemoryState } from "./memory-panel-state.ts";
import { renderMemoryWikiPanel as Wiki } from "./view.tsx";

export function AgentMemoryView(props: { state: AgentMemoryState }) {
  const model = createMemo(() => props.state.view());
  return <Wiki {...model().memoryWikiPanel} configOpening={props.state.configOpening()} />;
}
