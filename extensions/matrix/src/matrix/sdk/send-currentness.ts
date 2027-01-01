import { AsyncLocalStorage } from "node:async_hooks";

export class MatrixUnsentPlaintextError extends Error {}

export type MatrixSendCurrentnessCheck = (phase?: "encrypted-retry" | "dispatch") => void;

type MatrixPlaintextCheck = {
  refresh: () => Promise<void>;
  isCurrent: () => boolean;
};

const sendCurrentness = new AsyncLocalStorage<{
  client: object;
  assertCurrent: MatrixSendCurrentnessCheck;
  abortSignal?: AbortSignal;
  plaintext?: MatrixPlaintextCheck;
}>();

export function withMatrixSendCurrentness<T>(
  client: object,
  assertCurrent: MatrixSendCurrentnessCheck,
  run: () => T,
  abortSignal?: AbortSignal,
  plaintext?: MatrixPlaintextCheck,
): T {
  assertCurrent();
  return sendCurrentness.run({ client, assertCurrent, abortSignal, plaintext }, run);
}

export function captureMatrixSendContext(client: object) {
  const scope = sendCurrentness.getStore();
  return scope?.client === client ? scope : undefined;
}

export function captureMatrixSendCurrentness(
  client: object,
): MatrixSendCurrentnessCheck | undefined {
  return captureMatrixSendContext(client)?.assertCurrent;
}

export function withoutMatrixSendCurrentness<T>(run: () => T): T {
  return sendCurrentness.exit(run);
}
