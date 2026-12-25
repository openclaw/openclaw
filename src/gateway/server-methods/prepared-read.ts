import type { GatewayRequestHandler, GatewayRequestHandlerOptions, RespondFn } from "./types.js";

export type GatewayPreparedRead = {
  shareable?: boolean;
  run: (respond: RespondFn) => Promise<void> | void;
  assertCurrent?: () => void;
  prepareResponse?: (payload: unknown) => Promise<void>;
  respond?: RespondFn;
  release?: (outcome: "returned" | "threw") => void;
  beforeRespond?: () => void;
};

export function runPreparedRead(
  read: GatewayPreparedRead,
  options: GatewayRequestHandlerOptions,
  assertCurrent?: () => void,
  publishResult?: (response: Parameters<RespondFn>) => void,
) {
  if (!read.prepareResponse) {
    return read.run((...response) => {
      publishResult?.(response);
      sendPreparedRead(read, options, response, assertCurrent);
    });
  }
  let result: Parameters<RespondFn> | undefined;
  return Promise.resolve(
    read.run((...response) => {
      result = response;
    }),
  ).then(() => {
    if (result) {
      publishResult?.(result);
      return deliverPreparedRead(read, options, result, assertCurrent);
    }
  });
}

function sendPreparedRead(
  read: GatewayPreparedRead,
  options: GatewayRequestHandlerOptions,
  response: Parameters<RespondFn>,
  assertCurrent?: () => void,
): void {
  assertCurrent?.();
  if (response[0]) {
    read.assertCurrent?.();
    read.beforeRespond?.();
  }
  (read.respond ?? options.respond)(...response);
}

export function deliverPreparedRead(
  read: GatewayPreparedRead,
  options: GatewayRequestHandlerOptions,
  response: Parameters<RespondFn>,
  assertCurrent?: () => void,
): void | Promise<void> {
  if (response[0] && read.prepareResponse) {
    assertCurrent?.();
    return read
      .prepareResponse(response[1])
      .then(() => sendPreparedRead(read, options, response, assertCurrent));
  }
  sendPreparedRead(read, options, response, assertCurrent);
}

export type GatewayReadPreparation = (
  options: GatewayRequestHandlerOptions,
) => Promise<GatewayPreparedRead | undefined> | GatewayPreparedRead | undefined;

export type GatewayReadErrorHandler = (
  error: unknown,
  options: GatewayRequestHandlerOptions,
) => void;

export async function withPreparedGatewayRead(
  handler: GatewayRequestHandler,
  options: GatewayRequestHandlerOptions,
  consume: (read: GatewayPreparedRead) => Promise<void>,
): Promise<void> {
  let read: GatewayPreparedRead | undefined;
  let outcome: "returned" | "threw" = "returned";
  try {
    read = handler.prepareRead
      ? await handler.prepareRead(options)
      : { run: (respond) => handler({ ...options, respond }) };
    if (read) {
      await consume(read);
    }
  } catch (error) {
    outcome = "threw";
    if (!handler.onReadError) {
      throw error;
    }
    handler.onReadError(error, options);
  } finally {
    read?.release?.(outcome);
  }
}

export function createPreparedReadHandler(
  prepareRead: GatewayReadPreparation,
  onReadError?: GatewayReadErrorHandler,
) {
  const handler = Object.assign(
    async (options: GatewayRequestHandlerOptions): Promise<void> =>
      withPreparedGatewayRead(handler, options, async (read) => {
        await runPreparedRead(read, options);
      }),
    { prepareRead, onReadError },
  );
  return handler;
}
