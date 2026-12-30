import {
  composeThinkingAndContent,
  extractContentFromMessage,
  extractThinkingFromMessage,
  resolveFinalAssistantText,
} from "./tui-formatters.js";

const MAX_TRACKED_STREAM_RUNS = 200;

type RunStreamState = {
  thinkingText: string;
  contentText: string;
  displayText: string;
};

export class TuiStreamAssembler {
  private readonly runs = new Map<string, RunStreamState>();

  constructor(private readonly isProtectedRun?: (runId: string) => boolean) {}

  private createRunState(): RunStreamState {
    return {
      thinkingText: "",
      contentText: "",
      displayText: "",
    };
  }

  private updateRunState(state: RunStreamState, message: unknown, showThinking: boolean) {
    const thinkingText = extractThinkingFromMessage(message);
    const contentText = extractContentFromMessage(message);

    if (thinkingText) {
      state.thinkingText = thinkingText;
    }
    if (contentText) {
      state.contentText = contentText;
    }

    state.displayText = composeThinkingAndContent({
      thinkingText: state.thinkingText,
      contentText: state.contentText,
      showThinking,
    });
  }

  ingestDelta(runId: string, message: unknown, showThinking: boolean): string | null {
    const existing = this.runs.get(runId);
    const state = existing ?? this.createRunState();
    this.runs.delete(runId);
    this.runs.set(runId, state);
    if (!existing && this.runs.size > MAX_TRACKED_STREAM_RUNS) {
      for (const trackedRunId of this.runs.keys()) {
        if (this.runs.size <= MAX_TRACKED_STREAM_RUNS) {
          break;
        }
        if (!this.isProtectedRun?.(trackedRunId)) {
          this.runs.delete(trackedRunId);
        }
      }
    }
    const previousDisplayText = state.displayText;
    this.updateRunState(state, message, showThinking);

    if (!state.displayText || state.displayText === previousDisplayText) {
      return null;
    }

    return state.displayText;
  }

  hasDisplayText(runId: string): boolean {
    return Boolean(this.runs.get(runId)?.displayText);
  }

  finalize(runId: string, message: unknown, showThinking: boolean, errorMessage?: string): string {
    const state = this.runs.get(runId) ?? this.createRunState();
    this.updateRunState(state, message, showThinking);
    const responseText = resolveFinalAssistantText({
      finalText: state.contentText,
      errorMessage,
      message,
    });
    const omitEmptyPlaceholder = responseText === "(no output)" && Boolean(state.thinkingText);
    const finalText = composeThinkingAndContent({
      thinkingText: state.thinkingText,
      contentText: omitEmptyPlaceholder ? "" : responseText,
      showThinking,
    });

    this.runs.delete(runId);
    return finalText || "(no output)";
  }

  drop(runId: string) {
    this.runs.delete(runId);
  }

  clear() {
    this.runs.clear();
  }
}
