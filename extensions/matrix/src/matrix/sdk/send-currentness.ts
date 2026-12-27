import { AsyncLocalStorage } from "node:async_hooks";

export type MatrixSendCurrentnessCheck = (phase?: "encrypted-retry") => void;

const sendCurrentness = new AsyncLocalStorage<{
  client: object;
  assertCurrent: MatrixSendCurrentnessCheck;
  abortSignal?: AbortSignal;
  isStillPlaintext?: () => Promise<boolean>;
}>();

export function withMatrixSendCurrentness<T>(
  client: object,
  assertCurrent: MatrixSendCurrentnessCheck,
  run: () => T,
  abortSignal?: AbortSignal,
  isStillPlaintext?: () => Promise<boolean>,
): T {
  assertCurrent();
  return sendCurrentness.run({ client, assertCurrent, abortSignal, isStillPlaintext }, run);
}

export function captureMatrixSendContext(client: object) {
  const scope = sendCurrentness.getStore();
  return scope?.client === client ? scope : undefined;
}

export function captureMatrixSendCurrentness(client: object): (() => void) | undefined {
  return captureMatrixSendContext(client)?.assertCurrent;
}

export function withoutMatrixSendCurrentness<T>(run: () => T): T {
  return sendCurrentness.exit(run);
}
