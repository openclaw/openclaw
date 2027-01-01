import type { AcpRuntimeEvent, AcpRuntimeTurn, AcpRuntimeTurnResult } from "acpx/runtime";
import {
  findAgyTurnFailure,
  mayBecomeAgyNotice,
  stripAgyCompletionMarker,
} from "./antigravity-notice.js";

export function withAgyTurnFailure(turn: AcpRuntimeTurn): AcpRuntimeTurn {
  let controller!: ReadableStreamDefaultController<AcpRuntimeEvent>;
  const stream = new ReadableStream<AcpRuntimeEvent>({
    start(value) {
      controller = value;
    },
  });
  let open = true;
  let dropped = false;
  let text = "";
  let messageId: string | undefined;
  let messageStart = 0;
  let sinceToolStart = 0;
  let boundary: "message" | "tool" | undefined;
  let pending: { start: number; afterTool: boolean } | undefined;
  let usedTools = false;
  let noticeStart = -1;
  let held: AcpRuntimeEvent[] = [];

  const findFailure = () =>
    findAgyTurnFailure({
      textSinceTool: text.slice(sinceToolStart),
      lastMessage: text.slice(messageStart),
      hasMessageIds: messageId !== undefined,
      usedTools,
    });
  const emit = (event: AcpRuntimeEvent) => {
    if (open) {
      controller.enqueue(event);
    }
  };
  const emitInOrder = (event: AcpRuntimeEvent) => {
    if (held.length > 0) {
      held.push(event);
    } else {
      emit(event);
    }
  };
  const release = () => {
    const events = held;
    held = [];
    events.forEach(emit);
  };
  const close = () => {
    if (open) {
      open = false;
      controller.close();
    }
  };
  const observe = (event: AcpRuntimeEvent) => {
    if (event.type === "tool_call") {
      usedTools = true;
      boundary = "tool";
      if (held.length > 0 && !findFailure()) {
        release();
      }
      emitInOrder(event);
      return;
    }
    if (event.type !== "text_delta" || event.stream === "thought") {
      if (event.type === "text_delta") {
        boundary ??= "message";
      }
      emitInOrder(event);
      return;
    }
    const newMessage =
      event.messageId && messageId ? event.messageId !== messageId : boundary === "message";
    if (text && (newMessage || boundary === "tool")) {
      if (!text.endsWith("\n")) {
        text += "\n";
      }
      pending = {
        start: text.length,
        afterTool: boundary === "tool" || pending?.afterTool === true,
      };
    }
    boundary = undefined;
    messageId = event.messageId ?? messageId;
    const deltaStart = text.length;
    text += event.text;
    if (pending && stripAgyCompletionMarker(text.slice(pending.start), true).trim()) {
      messageStart = pending.start;
      if (pending.afterTool) {
        sinceToolStart = pending.start;
      }
      pending = undefined;
    }
    const searchStart = Math.max(0, deltaStart - 1);
    const lineBreak = text.slice(searchStart).lastIndexOf("\n⚠");
    if (lineBreak >= 0 || (deltaStart === 0 && text.startsWith("⚠"))) {
      release();
      noticeStart = lineBreak >= 0 ? searchStart + lineBreak + 1 : 0;
    }
    if (noticeStart < 0 || !mayBecomeAgyNotice(text.slice(noticeStart))) {
      noticeStart = -1;
      release();
      emit(event);
      return;
    }
    const visible = Math.max(0, noticeStart - deltaStart);
    if (visible > 0) {
      emit({ ...event, text: event.text.slice(0, visible) });
    }
    held.push({ ...event, text: event.text.slice(visible) });
  };

  const drained = (async () => {
    for await (const event of turn.events) {
      observe(event);
    }
  })();
  const result = turn.result.then(async (settled): Promise<AcpRuntimeTurnResult> => {
    if (settled.status === "completed" && settled.stopReason === "end_turn") {
      await drained;
      const message = findFailure();
      if (message) {
        held = held.filter((event) => event.type !== "text_delta" || event.stream === "thought");
        release();
        return { status: "failed", error: { code: "ACP_TURN_FAILED", message } };
      }
    }
    release();
    return settled;
  });
  const finish = () => {
    release();
    close();
  };
  void Promise.all([drained, result]).then(finish, (error: unknown) => {
    if (open) {
      open = false;
      controller.error(error);
    }
  });

  return {
    requestId: turn.requestId,
    get promptStarted() {
      return turn.promptStarted;
    },
    events: {
      async *[Symbol.asyncIterator]() {
        for await (const event of stream.values({ preventCancel: true })) {
          if (dropped) {
            return;
          }
          yield event;
        }
      },
    },
    result,
    cancel: (input) => turn.cancel(input),
    async closeStream(input) {
      dropped = true;
      close();
      await turn.closeStream(input);
    },
  };
}
