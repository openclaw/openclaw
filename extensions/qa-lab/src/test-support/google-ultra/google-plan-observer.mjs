import { once } from "node:events";
import { createServer } from "node:http";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  createGooglePlanFixtureFetch,
  GOOGLE_PLAN_INTERACTIONS_URL,
  GOOGLE_PLAN_TOKEN_URL,
} from "./google-plan-wire.mjs";

const targets = new Map(
  [GOOGLE_PLAN_TOKEN_URL, GOOGLE_PLAN_INTERACTIONS_URL].map((url) => [new URL(url).pathname, url]),
);

export function summarizeGooglePlanWireEvents(events) {
  const [initial, challenge, retry, refreshed, ...turns] = events;
  if (
    initial !== "refresh-attempt" ||
    challenge !== "nonce-challenge" ||
    retry !== "refresh-attempt" ||
    refreshed !== "refresh-ok" ||
    turns.length === 0 ||
    turns.some((event) => event !== "plan-turn-ok")
  ) {
    throw new Error(
      "Google plan QA requires exactly one challenged refresh and one successful retry before the authenticated turn",
    );
  }
  return {
    refreshRequests: events.filter((event) => event === "refresh-attempt").length,
    planTurns: turns.length,
    unexpectedRequests: events.filter((event) => event === "unexpected").length,
  };
}

// This listener belongs to the trusted scenario host. The Gateway can send requests,
// but it cannot write observations or choose the upstream fixture or target URL.
export async function startGooglePlanObserver({ origin, refreshToken, fetchImpl = fetch }) {
  const events = [];
  const record = (event) => events.push(event);
  const forward = createGooglePlanFixtureFetch({ origin, refreshToken, record, fetchImpl });
  /**
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:http").ServerResponse} res
   */
  async function handleRequest(req, res) {
    try {
      const target = targets.get(req.url);
      if (!target || req.method !== "POST") {
        throw new Error("Unexpected route");
      }
      if (target === GOOGLE_PLAN_TOKEN_URL) {
        record("refresh-attempt");
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) {
          throw new Error("Request is too large");
        }
        chunks.push(chunk);
      }
      const headers = new Headers();
      for (const key of [
        "authorization",
        "content-type",
        "dpop",
        "x-goog-api-key",
        "x-goog-user-project",
      ]) {
        if (typeof req.headers[key] === "string") {
          headers.set(key, req.headers[key]);
        }
      }
      const result = await forward(target, {
        method: "POST",
        headers,
        body: Buffer.concat(chunks),
        signal: AbortSignal.timeout(resolveTimeoutMs("plugin.qa-lab.google-plan-forward", 5_000)),
      });
      for (const key of ["content-type", "dpop-nonce"]) {
        const value = result.headers.get(key);
        if (value) {
          res.setHeader(key, value);
        }
      }
      res.writeHead(result.status).end(Buffer.from(await result.arrayBuffer()));
    } catch {
      record("unexpected");
      if (!res.headersSent) {
        res.writeHead(400);
      }
      res.end();
    }
  }
  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });
  server.requestTimeout = 5000;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: "http://127.0.0.1:" + server.address().port,
    readEvents: () => [...events],
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(new Error("Google plan observer failed to close", { cause: error }));
          } else {
            resolve();
          }
        });
        server.closeAllConnections();
      }),
  };
}
