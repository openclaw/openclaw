export function createDeferredEventBuffer<T>(
  sink: { push(event: T): void },
  options?: { markBufferedDeltas?: boolean },
) {
  let events: T[] = [];
  return {
    push(event: T): void {
      events.push(event);
    },
    flush(): void {
      for (const event of events) {
        if (
          options?.markBufferedDeltas &&
          event &&
          typeof event === "object" &&
          "type" in event &&
          (event.type === "text_delta" ||
            event.type === "thinking_delta" ||
            event.type === "toolcall_delta")
        ) {
          sink.push({ ...event, buffered: true });
        } else {
          sink.push(event);
        }
      }
      events = [];
    },
    discard(): void {
      events = [];
    },
  };
}
