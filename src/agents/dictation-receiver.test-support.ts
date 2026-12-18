import type { IncomingMessage, ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";

export async function withDictationReceiver(
  respond: (body: string, response: ServerResponse, request: IncomingMessage) => void,
  run: (origin: string) => Promise<void>,
) {
  const errors: unknown[] = [];
  await withServer((req, res) => {
    void text(req)
      .then((body) => respond(body, res, req))
      .catch((error: unknown) => {
        errors.push(error);
        res.destroy();
      });
  }, run);
  if (errors.length) {
    throw new AggregateError(errors, "Dictation receiver failed");
  }
}
