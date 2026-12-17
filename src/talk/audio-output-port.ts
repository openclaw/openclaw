import type { MessagePort } from "node:worker_threads";
import { recordWorkerMessage } from "../infra/worker-message-metrics.js";
import { createRealtimeVoiceAudioQueue } from "./realtime-session-lifecycle.js";

export type RealtimeVoiceAudioOutputPort = { port: MessagePort; state: SharedArrayBuffer };
export type RealtimeVoiceAudioOutputMessage =
  | { type: "audio"; audio: Uint8Array }
  | { type: "clear" }
  | { type: "flushed"; marker: number };

export function createRealtimeVoiceAudioPortSender(output: RealtimeVoiceAudioOutputPort) {
  const fence = new Int32Array(output.state, 0, 1);
  const queue = createRealtimeVoiceAudioQueue("drop-oldest");
  let closed = false;
  let inFlight = false;
  let pendingFlush: number | undefined;
  const live = () => !closed && Atomics.load(fence, 0) === 0;
  const flush = () => {
    if (!live() || inFlight) {
      return;
    }
    const audio = queue.dequeue();
    if (!audio) {
      if (pendingFlush !== undefined) {
        const marker = pendingFlush;
        pendingFlush = undefined;
        output.port.postMessage(
          { type: "flushed", marker } satisfies RealtimeVoiceAudioOutputMessage,
          [],
        );
        recordWorkerMessage("realtime", "to_worker");
      }
      return;
    }
    const byteLength = audio.byteLength;
    inFlight = true;
    output.port.postMessage({ type: "audio", audio } satisfies RealtimeVoiceAudioOutputMessage, [
      audio.buffer,
    ]);
    recordWorkerMessage("realtime", "to_worker", byteLength);
  };
  const acknowledge = (message: { type: "ack" } | { type: "flush"; marker: number }) => {
    recordWorkerMessage("realtime", "from_worker");
    if (!live()) {
      return;
    }
    if (message.type === "flush") {
      pendingFlush = message.marker;
    } else if (message.type === "ack") {
      inFlight = false;
    } else {
      return;
    }
    flush();
  };
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    Atomics.store(fence, 0, 1);
    queue.clear();
    pendingFlush = undefined;
    output.port.off("message", acknowledge);
    output.port.off("close", close);
    output.port.close();
  };
  output.port.on("message", acknowledge);
  output.port.on("close", close);
  return {
    sendAudio(audio: Buffer): void {
      if (!live()) {
        return;
      }
      queue.enqueue(audio);
      flush();
    },
    clear(): void {
      if (!live()) {
        return;
      }
      queue.clear();
      output.port.postMessage({ type: "clear" } satisfies RealtimeVoiceAudioOutputMessage, []);
      recordWorkerMessage("realtime", "to_worker");
    },
    close,
  };
}
