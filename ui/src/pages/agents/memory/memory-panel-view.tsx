import type { AgentMemoryState } from "./memory-panel-state.ts";
import { MemoryWiki } from "./view.tsx";

export function AgentMemoryView(props: { state: AgentMemoryState }) {
  return <MemoryWiki {...props.state.view()} configOpening={props.state.configOpening()} />;
}
