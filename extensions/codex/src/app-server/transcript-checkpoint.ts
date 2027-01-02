import {
  embeddedAgentLog,
  formatErrorMessage,
  projectAgentHarnessTranscriptMessageForDisplay,
  type AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createNativeSessionBindingScope } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import { isMirroredAgentMessage } from "./transcript-mirror-attestation.js";
import type { CodexCheckpointMirrorState } from "./transcript-mirror-write.js";
import { codexTranscriptMirrorRuntime } from "./transcript-mirror.js";
import { attachCodexMirrorIdentity } from "./upstream-prompt-provenance.js";

export type CodexTranscriptCheckpointEntry = {
  read: () => AgentMessage | undefined;
  ready?: (steering: boolean) => boolean;
  saved?: () => void;
  refused?: () => boolean;
};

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
    private readonly params: CodexRunAttemptParams,
    private readonly threadId: string,
    private readonly turnId: string,
  ) {}

  nextTimestamp = (): number => {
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
    if (this.state === "open") {
      this.state = close ? "closed" : "open";
      void this.queue(close ? "close" : "ready").catch(() => undefined);
    }
    return this.writing;
  }

  flushForSteer(assertSteeringActive: () => void): Promise<void> {
    return this.state === "open" ? this.queue("steer", assertSteeringActive) : this.writing;
  }

  private queue(mode: "ready" | "steer" | "close", assertCurrent?: () => void): Promise<void> {
    const attempt = () => this.write(mode, assertCurrent);
    const write = this.writing.then(() =>
      mode === "steer" ? attempt().catch(attempt) : attempt(),
    );
    this.writing = write.catch((error: unknown) => {
      embeddedAgentLog.warn("failed to checkpoint codex app-server transcript", {
        runId: this.params.runId,
        sessionId: this.params.sessionId,
        error: formatErrorMessage(error),
      });
      if (mode === "steer") {
        const kept = this.pending.filter((entry) => !entry.refused?.());
        this.pending.splice(0, this.pending.length, ...kept);
      }
    });
    return write;
  }

  private async write(
    mode: "ready" | "steer" | "close",
    assertCurrent?: () => void,
  ): Promise<void> {
    const blocked =
      mode === "ready" ? this.pending.findIndex((entry) => entry.ready?.(false) === false) : -1;
    const entries = this.pending
      .slice(0, blocked < 0 ? undefined : blocked)
      .filter((entry) => mode !== "steer" || entry.ready?.(true) !== false);
    if (entries.length === 0) {
      return;
    }
    const messages: AgentMessage[] = [];
    const positions: number[] = [];
    for (const [index, entry] of entries.entries()) {
      const message = entry.read();
      if (message && isMirroredAgentMessage(message)) {
        messages.push(
          projectAgentHarnessTranscriptMessageForDisplay({
            hidden: this.params.privateCompletion === true || this.params.trigger === "memory",
            privateCompletion: this.params.privateCompletion,
            inputProvenance: this.params.inputProvenance,
            message,
          }),
        );
        positions.push(index + 1);
      }
    }
    let settledEntries = 0;
    let settledMessages = 0;
    const settle = (end: number) => {
      for (const entry of entries.slice(settledEntries, end)) {
        this.pending.splice(this.pending.indexOf(entry), 1);
        entry.saved?.();
      }
      settledEntries = end;
    };
    await codexTranscriptMirrorRuntime.mirror({
      assertWriteCurrent: createNativeSessionBindingScope(() => {
        if (this.state === "abandoned") {
          throw new Error("Codex transcript checkpoint was retired before write");
        }
        assertCurrent?.();
      }).assertLegacyCurrent,
      ...this.params.sessionTarget,
      sessionId: this.params.sessionId,
      cwd: this.params.workspaceDir,
      messages,
      idempotencyScope: `codex-app-server:${this.threadId}`,
      runId: this.params.runId,
      runMirrorIdentityPrefix: `${this.turnId}:`,
      prepareAssistantTranscriptMessage: this.params.prepareAssistantTranscriptMessage,
      config: this.params.config,
      omittedMirrorIdentities: this.omittedMirrorIdentities,
      checkpoint: {
        state: this.mirrorState,
        advance: (progress) => {
          settledMessages += progress;
          settle(positions[settledMessages - 1]!);
        },
      },
    });
    if (this.state !== "abandoned") {
      settle(entries.length);
    }
  }
}
