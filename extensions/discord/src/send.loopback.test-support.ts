// Vitest-free loopback Discord REST helper shared by send tests and test-api.
import { createServer } from "node:http";
import { RequestClient } from "./internal/rest.js";

type DiscordLoopbackRequest = {
  body: string;
  contentType: string | undefined;
  method: string | undefined;
  path: string | undefined;
};

export async function createDiscordLoopbackRest(options?: {
  queueRequests?: boolean;
  respond?: (request: DiscordLoopbackRequest) => unknown;
  status?: (request: DiscordLoopbackRequest) => number;
}): Promise<{
  rest: RequestClient;
  requests: DiscordLoopbackRequest[];
  close: () => Promise<void>;
}> {
  const requests: DiscordLoopbackRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("error", (error) => response.destroy(error));
    request.on("end", () => {
      const received = {
        body: Buffer.concat(chunks).toString("utf8"),
        contentType: request.headers["content-type"],
        method: request.method,
        path: request.url,
      };
      requests.push(received);
      // server.close() does not await the fetch client's deferred keep-alive timer.
      response.writeHead(options?.status?.(received) ?? 200, {
        "Content-Type": "application/json",
        Connection: "close",
      });
      response.end(
        JSON.stringify(
          options?.respond?.(received) ??
            (request.method === "GET"
              ? { id: "789", type: 0 }
              : { id: "loopback-message", channel_id: "789" }),
        ),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Discord loopback server did not bind to a TCP port");
  }
  return {
    rest: new RequestClient("test-token", {
      baseUrl: `http://127.0.0.1:${address.port}`,
      queueRequests: options?.queueRequests ?? false,
    }),
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
      }),
  };
}
