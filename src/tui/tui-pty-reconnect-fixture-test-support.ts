import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { PtyRun } from "./tui-pty-test-support.js";

export function createTuiReconnectRelease(tempDir: string, holdReconnect = false) {
  const releasePath = holdReconnect ? path.join(tempDir, "reconnect.release") : undefined;
  let releasePromise: Promise<void> | undefined;
  const releaseReconnect = () => {
    releasePromise ??= releasePath ? writeFile(releasePath, "") : Promise.resolve();
    return releasePromise;
  };
  return {
    env: { OPENCLAW_TUI_PTY_RECONNECT_RELEASE_PATH: releasePath },
    releaseReconnect,
    wrapDispose(run: PtyRun) {
      if (!releasePath) {
        return;
      }
      const dispose = run.dispose;
      run.dispose = async () => {
        try {
          await releaseReconnect();
        } finally {
          await dispose();
        }
      };
    },
  };
}

export const TUI_PTY_RECONNECT_FIXTURE = {
  variables: `
      const disconnectReason = process.env.OPENCLAW_TUI_PTY_DISCONNECT_REASON;
      const reconnectReleasePath = process.env.OPENCLAW_TUI_PTY_RECONNECT_RELEASE_PATH;
      const reconnectOutcome = process.env.OPENCLAW_TUI_PTY_RECONNECT_OUTCOME;
      const peerMessage = { role: "user", content: "Peer message", __openclaw: { id: "peer", seq: 1 } };
      const reconnectMembership = process.env.OPENCLAW_TUI_PTY_RECONNECT_MEMBERSHIP;
      const replacementReconnect = ["replacement", "appeared", "gap"].includes(reconnectOutcome);
      let disconnectPending = disconnectReason === undefined
        ? 0
        : Number(process.env.OPENCLAW_TUI_PTY_DISCONNECT_COUNT ?? 1);
      let reconnectHistoryReady = false;
      let lateFinalScheduled = false;
      let reconnectRunId = "run-reconnect-fixture";
      let reconnectSessionKey = "agent:main:main";
      let replacementReconnectHistoryLoads = 0;
  `,
  disconnect: `
        emitDisconnect() {
          if (disconnectPending === 0 && reconnectMembership) {
            this.onEvent?.({
              event: "chat",
              payload: {
                runId: "run-reconnect-replacement",
                sessionKey: reconnectSessionKey,
                seq: 2,
                state: "final",
                message: { role: "assistant", content: "PTY_REPLACEMENT_FINAL" },
              },
            });
          }
          if (disconnectPending <= 0 || disconnectReason === undefined) return;
          disconnectPending -= 1;
          reconnectHistoryReady = true;
          if (reconnectOutcome === "gap") {
            this.onGap?.({ expected: 2, received: 3 });
            return;
          }
          record("disconnect");
          this.onDisconnected?.(disconnectReason);
          if (reconnectReleasePath) {
            const reconnect = () => {
              if (!existsSync(reconnectReleasePath)) return;
              watcher.close();
              this.onConnected?.();
            };
            const watcher = watch(dirname(reconnectReleasePath), reconnect);
            // Register first so a release created before or during watch setup is observed.
            reconnect();
          } else {
            setTimeout(() => {
              this.onConnected?.();
              if (reconnectOutcome === "recreated") {
                this.onEvent?.({
                  event: "session.message",
                  payload: {
                    sessionKey: reconnectSessionKey,
                    sessionId: "recreated",
                    updatedAt: Date.now(),
                    message: peerMessage,
                  },
                });
              }
            }, 50);
          }
        }
  `,
  sendChat: `
          if (reconnectOutcome === "recreated" && opts.message.startsWith("/followup ")) {
            reconnectSessionKey = opts.sessionKey;
            return { runId, status: "queued" };
          }
          if (reconnectOutcome && opts.message === "reconnect terminal proof") {
            reconnectRunId = runId;
            reconnectSessionKey = opts.sessionKey;
            queueMicrotask(() => this.onEvent?.({
              event: "chat",
              payload: {
                runId,
                sessionKey: opts.sessionKey,
                seq: 1,
                state: "delta",
                message: { role: "assistant", content: "PTY_RECONNECT_PARTIAL" },
              },
            }));
            return { runId };
          }
  `,
  loadHistory: `
          if (reconnectOutcome === "recreated") {
            if (reconnectHistoryReady) record("recreatedHistory", { inputRunIds: opts.inputRunIds ?? [] });
            const sessionId = reconnectHistoryReady ? "recreated" : "original";
            return {
              sessionInfo: { key: sessionKey, sessionId },
              messages: reconnectHistoryReady ? [peerMessage] : [],
            };
          }
          if (reconnectHistoryReady && reconnectOutcome) {
            if (
              !lateFinalScheduled &&
              (reconnectOutcome === "interrupted" || reconnectOutcome === "failed")
            ) {
              lateFinalScheduled = true;
              setTimeout(() => {
                record("lateFinal");
                this.onEvent?.({
                  event: "chat",
                  payload: {
                    runId: reconnectRunId,
                    sessionKey: reconnectSessionKey,
                    state: "final",
                    message: { role: "assistant", content: "PTY_LATE_RECONNECT_FINAL" },
                  },
                });
              }, 100);
            }
            if (replacementReconnect) {
              replacementReconnectHistoryLoads += 1;
              record("replacementReconnectHistory", {
                attempt: replacementReconnectHistoryLoads,
              });
              if (replacementReconnectHistoryLoads > 1 && !reconnectMembership) {
                return {
                  sessionInfo: { ...sessionEntry(sessionKey), status: "done" },
                  messages: [{ role: "assistant", content: "PTY_RECONNECT_RECOVERED" }],
                };
              }
            }
            const sessionInfo = {
              ...sessionEntry(sessionKey),
              ...(reconnectMembership === "replacement"
                ? { activeRunIds: ["run-reconnect-replacement"] }
                : reconnectMembership === "concurrent"
                  ? { activeRunIds: [reconnectRunId, "run-reconnect-replacement"] }
                  : {}),
              ...(reconnectOutcome === "interrupted"
                ? { status: "killed", abortedLastRun: true }
                : reconnectOutcome === "failed"
                  ? { status: "failed", lastRunError: "fixture provider failed" }
                  : { status: reconnectOutcome === "completed" ? "done" : "running" }),
            };
            return {
              sessionInfo,
              messages: reconnectOutcome === "completed"
                ? [{ role: "assistant", content: "PTY_RECONNECT_COMPLETED" }]
                : [],
              ...(reconnectOutcome === "active" || replacementReconnect
                ? {
                    inFlightRun: {
                      runId: replacementReconnect ? "run-reconnect-replacement" : reconnectRunId,
                      text: replacementReconnect
                        ? "PTY_RECONNECT_REPLACEMENT"
                        : "PTY_RECONNECT_PARTIAL",
                    },
                  }
                : {}),
            };
          }
  `,
} as const;
