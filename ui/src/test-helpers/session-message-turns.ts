function createTurnRows(startedAt: number) {
  let seq = 0;
  const row = (
    id: string,
    message: Record<string, unknown>,
    runId?: string,
    joinedRunId?: string,
  ) => {
    seq += 1;
    return {
      timestamp: startedAt + seq * 1_000,
      ...message,
      __openclaw: {
        id,
        seq,
        ...(runId ? { runId } : {}),
        ...(joinedRunId ? { steerTargetRunId: joinedRunId } : {}),
      },
    };
  };
  const input = (id: string, runId: string, content: string, joinedRunId?: string) =>
    row(
      id,
      {
        role: "user",
        content,
        idempotencyKey: `${runId}:user`,
        provenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:dashboard:supervisor",
          sourceTool: "sessions_send",
        },
      },
      undefined,
      joinedRunId,
    );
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
  return { input, work, silentEnd };
}

/** Raw transcript of silent turns: two started by another session, one by a finished command. */
export function sessionMessageTurns(startedAt: number): Record<string, unknown>[] {
  const { input, work, silentEnd } = createTurnRows(startedAt);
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

/** Raw transcript of a silent background turn that a message from another session joins midway. */
export function joinedSessionMessageTurn(startedAt: number): Record<string, unknown>[] {
  const { input, work, silentEnd } = createTurnRows(startedAt);
  return [
    ...work("earlier", "busy-run", "The background check is still running."),
    input("joined", "joined-run", "Which job is stuck?", "busy-run"),
    ...work("later", "busy-run", "The stuck job is the second one."),
    silentEnd("busy-end", "busy-run"),
  ];
}

/** Raw transcript of a silent background turn whose tool is still running when a message joins. */
export function sessionMessageDuringTool(startedAt: number): Record<string, unknown>[] {
  const { input, work, silentEnd } = createTurnRows(startedAt);
  const [call, result] = work("earlier", "busy-run", "The background check is still running.");
  return [
    call!,
    input("joined", "joined-run", "Which job is stuck?", "busy-run"),
    result!,
    silentEnd("busy-end", "busy-run"),
  ];
}

/** Raw transcript of a turn whose tool, started for one message, still runs when another joins. */
export function sessionMessagesAroundTool(startedAt: number): Record<string, unknown>[] {
  const { input, work, silentEnd } = createTurnRows(startedAt);
  const first = input("first", "busy-run", "Check the queue.");
  const [call, result] = work("check", "busy-run", "Checking the queue.");
  return [
    first,
    call!,
    input("second", "second-run", "Which job is stuck?", "busy-run"),
    result!,
    silentEnd("busy-end", "busy-run"),
  ];
}
