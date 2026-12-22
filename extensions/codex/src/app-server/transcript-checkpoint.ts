import {
  embeddedAgentLog,
  formatErrorMessage,
  projectAgentHarnessTranscriptMessageForDisplay,
  type AgentMessage,
  type EmbeddedRunAttemptParamsV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createNativeSessionBindingScope } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import { isMirroredAgentMessage } from "./transcript-mirror-attestation.js";
import type { CodexCheckpointMirrorState } from "./transcript-mirror-write.js";
import { codexTranscriptMirrorRuntime } from "./transcript-mirror.js";
import { attachCodexMirrorIdentity } from "./upstream-prompt-provenance.js";

export type CodexTranscriptCheckpointEntry = {
  read: () => AgentMessage | undefined;
  ready?: () => boolean;
};

/** Commits completed work in receipt order without waiting for the enclosing turn. */
export class CodexTranscriptCheckpoint {
  readonly omittedMirrorIdentities = new Set<string>();
  private readonly pending: CodexTranscriptCheckpointEntry[] = [];
  private readonly commentaryItemIds = new Set<string>();
  private lastTimestamp = 0;
  private writing = Promise.resolve();
  private readonly mirrorState: CodexCheckpointMirrorState = {
    tainted: false,
  };
  private state: "open" | "closed" | "abandoned" = "open";

  constructor(
    private readonly params: EmbeddedRunAttemptParamsV2,
    private readonly threadId: string,
    private readonly turnId: string,
  ) {}

  nextTimestamp = (): number => {
    // Reasoning, commentary, and tool mirrors share this clock so equal wall-clock values
    // still preserve the app-server receipt order in the durable transcript.
    this.lastTimestamp = Math.max(Date.now(), this.lastTimestamp + 1);
    return this.lastTimestamp;
  };

  enqueueCommentary = (itemId: string, entry: CodexTranscriptCheckpointEntry): void => {
    if (
      this.params.config?.ui?.prefs?.chatPersistCommentary === false ||
      this.commentaryItemIds.has(itemId)
    ) {
      return;
    }
    this.commentaryItemIds.add(itemId);
    this.enqueue({
      ...entry,
      read: () => {
        const message = entry.read();
        return message
          ? attachCodexMirrorIdentity(message, `${this.turnId}:commentary:${itemId}`)
          : undefined;
      },
    });
  };

  enqueue = (entry: CodexTranscriptCheckpointEntry): void => {
    if (this.params.sessionTarget && this.state === "open") {
      this.pending.push(entry);
    }
  };

  abandon(): void {
    this.state = "abandoned";
    this.pending.length = 0;
  }

  flush(close = false): Promise<void> {
    if (this.state !== "open") {
      return this.writing;
    }
    this.state = close ? "closed" : "open";
    this.writing = this.writing.then(async () => {
      // An unfinished commentary item or linked raw patch output owns its place
      // in history. Later work cannot overtake it; teardown records what arrived.
      const blocked = close ? -1 : this.pending.findIndex((entry) => entry.ready?.() === false);
      const count = blocked < 0 ? this.pending.length : blocked;
      if (count === 0) {
        return;
      }
      try {
        const messages: AgentMessage[] = [];
        const positions: number[] = [];
        for (const [index, entry] of this.pending.slice(0, count).entries()) {
          const message = entry.read();
          if (message && isMirroredAgentMessage(message)) {
            messages.push(
              projectAgentHarnessTranscriptMessageForDisplay({
                hidden: this.params.privateCompletion === true || this.params.trigger === "memory",
                inputProvenance: this.params.inputProvenance,
                message,
              }),
            );
            positions.push(index + 1);
          }
        }
        let settledEntries = 0;
        let settledMessages = 0;
        await codexTranscriptMirrorRuntime.mirror({
          assertWriteCurrent: createNativeSessionBindingScope(() => {
            if (this.state === "abandoned") {
              throw new Error("Codex transcript checkpoint was retired before write");
            }
          }).assertLegacyCurrent,
          ...this.params.sessionTarget,
          sessionId: this.params.sessionId,
          cwd: this.params.workspaceDir,
          messages,
          idempotencyScope: `codex-app-server:${this.threadId}`,
          runId: this.params.runId,
          runMirrorIdentityPrefix: `${this.turnId}:`,
          config: this.params.config,
          omittedMirrorIdentities: this.omittedMirrorIdentities,
          checkpoint: {
            state: this.mirrorState,
            advance: (progress) => {
              settledMessages += progress;
              const next = positions[settledMessages - 1]!;
              this.pending.splice(0, next - settledEntries);
              settledEntries = next;
            },
          },
        });
        this.pending.splice(0, count - settledEntries);
      } catch (error) {
        // Keep the pending prefix for the next observed boundary/final mirror.
        // Persistence failure must not turn completed tool work into a retry.
        embeddedAgentLog.warn("failed to checkpoint codex app-server transcript", {
          runId: this.params.runId,
          sessionId: this.params.sessionId,
          error: formatErrorMessage(error),
        });
      }
    });
    return this.writing;
  }
}
