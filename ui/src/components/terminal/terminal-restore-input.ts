import { onSettled } from "solid-js";
import { listen } from "../../lib/reactive/listener.ts";

export type TerminalRestoreInput = ReturnType<typeof observeTerminalRestoreInput>;

export function observeTerminalRestoreInput(document: Document, signal?: AbortSignal) {
  const input = { interacted: false, stop };
  const onInteraction = () => {
    input.interacted = true;
    stop();
  };
  function stop() {
    stopPointer();
    stopKeyboard();
    stopAbort?.();
  }
  const stopPointer = listen(document, "pointerdown", onInteraction, true);
  const stopKeyboard = listen(document, "keydown", onInteraction, true);
  const stopAbort = signal && listen(signal, "abort", stop, { once: true });
  return input;
}

export function createTerminalOpeningInput() {
  const input = observeTerminalRestoreInput(document);
  onSettled(() => input.stop);
  return input;
}
