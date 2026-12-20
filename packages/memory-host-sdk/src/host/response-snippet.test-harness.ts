import { expect, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../../test/helpers/promise.js";

export function streamingTextResponse(params: {
  body: string;
  status: number;
  headers?: HeadersInit;
  onCancel: () => void;
}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(params.body));
    },
    cancel: params.onCancel,
  });
  return new Response(stream, { status: params.status, headers: params.headers });
}

export async function expectPendingResponseAbort(params: {
  prefix?: string;
  status?: number;
  reason: Error;
  notStartedMessage: string;
  testSignal: AbortSignal;
  start: (response: Response, signal: AbortSignal) => Promise<unknown>;
  afterUnlock?: (signal: AbortSignal) => void;
}) {
  const readStarted = createDeferred();
  const cancel = vi.fn<(reason?: unknown) => void>();
  let prefix = params.prefix;
  let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        start(controller) {
          bodyController = controller;
        },
        pull(controller) {
          if (prefix !== undefined) {
            controller.enqueue(new TextEncoder().encode(prefix));
            prefix = undefined;
          } else {
            readStarted.resolve();
          }
        },
        cancel,
      },
      { highWaterMark: 0 },
    ),
    { status: params.status ?? 200 },
  );
  const caller = new AbortController();
  let settled: Promise<unknown> | undefined;
  try {
    const operation = params.start(response, caller.signal);
    settled = operation.then(
      () => undefined,
      (error: unknown) => error,
    );
    await withinTest(
      awaitGateBeforeSettlement(readStarted.promise, operation, params.notStartedMessage),
      params.testSignal,
    );
    expect(response.body?.locked).toBe(true);
    caller.abort(params.reason);

    await expect(withinTest(settled, params.testSignal)).resolves.toBe(params.reason);
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
    params.afterUnlock?.(caller.signal);
  } finally {
    caller.abort(params.reason);
    bodyController?.error(new Error("response fixture disposed"));
    await settled;
  }
}
