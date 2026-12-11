type ChatTraceFrame = { event?: string; seq?: number; payload?: unknown };

export function traceChatDecision(frame: ChatTraceFrame, decision: string, reason: string): void {
  if (
    typeof window === "undefined" ||
    new URLSearchParams(window.location.search).get("gatewayTrace") !== "1" ||
    (frame.event !== "chat" && frame.event !== "history")
  ) {
    return;
  }
  const payload = frame.payload as { runId?: unknown; state?: unknown } | undefined;
  const state = payload?.state;
  const kind =
    frame.event === "history"
      ? "history"
      : state === "delta" || state === "final" || state === "error" || state === "aborted"
        ? state
        : "chat";
  const atMs = Date.now();
  const runId = payload?.runId;
  const emit = (runHash?: string) =>
    console.info(
      "[gateway-chat-decision] " +
        JSON.stringify({
          atMs,
          kind,
          runHash,
          seq: frame.seq,
          decision,
          reason,
        }),
    );
  if (typeof runId !== "string" || !globalThis.crypto?.subtle) {
    emit();
    return;
  }
  void crypto.subtle.digest("SHA-256", new TextEncoder().encode(runId)).then(
    (digest) =>
      emit(
        Array.from(new Uint8Array(digest).slice(0, 12), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join(""),
      ),
    () => emit(),
  );
}

// Trace only queue metadata, never message text, routing keys, or credentials.
export function traceChatOutbox(
  stage: string,
  fields: Record<string, string | boolean | number | undefined> = {},
): void {
  if (
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("gatewayTrace") === "1"
  ) {
    console.info("[gateway-chat-outbox] " + JSON.stringify({ atMs: Date.now(), stage, ...fields }));
  }
}
