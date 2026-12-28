import { REPETITIVE_OUTPUT_ERROR_CODE, type AssistantMessage } from "@openclaw/llm-core/types";
import { REPETITIVE_OUTPUT_ERROR_MESSAGE, REPETITIVE_OUTPUT_STOPPED_TEXT } from "./errors.js";
import { RepetitionWatch } from "./repetition-guard.js";
import type { AgentLoopConfig } from "./types.js";

export class AssistantRepetitionGuard {
  private blocks = new Map<number, { watch: RepetitionWatch; seen: string; deltaEnd: number }>();

  private readonly mode: AgentLoopConfig["repetitionGuard"];

  constructor(mode: AgentLoopConfig["repetitionGuard"] = "standard") {
    this.mode = mode;
  }

  check(
    message: AssistantMessage,
    committed: number,
    contentIndex?: number,
    delta?: string,
  ): AssistantMessage | undefined {
    const end = contentIndex === undefined ? message.content.length : contentIndex + 1;
    for (let index = contentIndex ?? committed; index < end; index++) {
      const block = message.content[index];
      const text =
        block?.type === "text"
          ? block.text
          : block?.type === "thinking"
            ? block.thinking
            : undefined;
      if (text === undefined || index < committed) {
        continue;
      }
      let state = this.blocks.get(index);
      let fresh: string | undefined;
      if (state && text.length >= state.seen.length) {
        if (delta !== undefined) {
          const offset = state.deltaEnd;
          state.deltaEnd += delta.length;
          fresh = delta.slice(Math.max(0, state.seen.length - offset));
        } else if (text.startsWith(state.seen)) {
          fresh = text.slice(state.seen.length);
        }
      }
      if (!state || fresh === undefined) {
        state = {
          watch: new RepetitionWatch(this.mode),
          seen: "",
          deltaEnd: state ? text.length : (delta?.length ?? 0),
        };
        this.blocks.set(index, state);
        fresh = text;
      }
      state.seen += fresh;
      const stopped = state.watch.feed(fresh);
      if (stopped) {
        return {
          ...message,
          providerReplay: undefined,
          content: [
            ...message.content.slice(0, committed),
            ...message.content.slice(committed, index).filter((item) => item.type !== "toolCall"),
            { type: "text", text: REPETITIVE_OUTPUT_STOPPED_TEXT },
          ],
          stopReason: "error",
          endTurn: true,
          errorCode: REPETITIVE_OUTPUT_ERROR_CODE,
          errorMessage: REPETITIVE_OUTPUT_ERROR_MESSAGE,
        };
      }
    }
    return undefined;
  }
}
