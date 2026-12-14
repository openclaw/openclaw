import { once } from "node:events";
import { createServer } from "node:http";
import {
  createGooglePlanFixtureFetch,
  GOOGLE_PLAN_INTERACTIONS_URL,
  GOOGLE_PLAN_TOKEN_URL,
} from "./google-ai-ultra-oauth-mock-preload.mjs";

const targets = new Map(
  [GOOGLE_PLAN_TOKEN_URL, GOOGLE_PLAN_INTERACTIONS_URL].map((url) => [new URL(url).pathname, url]),
);

// This listener belongs to the trusted scenario host. The Gateway can send requests,
// but it cannot write observations or choose the upstream fixture or target URL.
export async function startGooglePlanObserver({ origin, refreshToken }) {
  const events = [];
  const record = (event) => events.push(event);
  const forward = createGooglePlanFixtureFetch({ origin, refreshToken, record, fetchImpl: fetch });
  const server = createServer(async (req, res) => {
    const initialCount = events.length;
    try {
      const target = targets.get(req.url);
      if (!target || req.method !== "POST") throw new Error("Unexpected route");
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) throw new Error("Request is too large");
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
        if (typeof req.headers[key] === "string") headers.set(key, req.headers[key]);
      }
      const result = await forward(target, {
        method: "POST",
        headers,
        body: Buffer.concat(chunks),
        signal: AbortSignal.timeout(5000),
      });
      for (const key of ["content-type", "dpop-nonce"]) {
        const value = result.headers.get(key);
        if (value) res.setHeader(key, value);
      }
      res.writeHead(result.status).end(Buffer.from(await result.arrayBuffer()));
    } catch {
      if (events.length === initialCount || events.at(-1) !== "unexpected") record("unexpected");
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  server.requestTimeout = 5000;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: "http://127.0.0.1:" + server.address().port,
    readEvents: () => [...events],
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
