/** Raw transcript of silent turns: two started by another session, one by a finished command. */
export function sessionMessageTurns(startedAt: number): Record<string, unknown>[] {
  let seq = 0;
  const row = (id: string, message: Record<string, unknown>, runId?: string) => {
    seq += 1;
    return {
      timestamp: startedAt + seq * 1_000,
      ...message,
      __openclaw: { id, seq, ...(runId ? { runId } : {}) },
    };
  };
  const input = (id: string, runId: string, content: string) =>
    row(id, {
      role: "user",
      content,
      idempotencyKey: `${runId}:user`,
      provenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:main:dashboard:supervisor",
        sourceTool: "sessions_send",
      },
    });
  const work = (id: string, runId: string, text: string) => [
    row(
      id,
      {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "text", text },
          {
            type: "toolCall",
            id: `${id}-call`,
            name: "exec",
            arguments: { command: "git status" },
          },
        ],
      },
      runId,
    ),
    row(
      `${id}-result`,
      {
        role: "toolResult",
        toolCallId: `${id}-call`,
        toolName: "exec",
        isError: false,
        content: [{ type: "text", text: "Clean" }],
      },
      runId,
    ),
  ];
  const silentEnd = (id: string, runId: string) =>
    row(
      id,
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "NO_REPLY" }] },
      runId,
    );
  return [
    input("request", "request-run", "One of your jobs is stuck. Please restart it."),
    ...work(
      "work",
      "request-run",
      "The stuck job came from my queue. I am restarting only that job.",
    ),
    silentEnd("request-end", "request-run"),
    ...work("wake", "wake-run", "The background command finished."),
    silentEnd("wake-end", "wake-run"),
    input("notice", "notice-run", "The disk is free again. Leave the queue as it is."),
    silentEnd("notice-end", "notice-run"),
  ];
}
