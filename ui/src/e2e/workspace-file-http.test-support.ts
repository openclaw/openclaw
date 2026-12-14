import { createServer, request } from "node:http";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";

type Fixture = { body: string | Buffer; mimeType: string; filename?: string };

/** HTTP is required because browser-managed downloads bypass Playwright routes. */
export async function startWorkspaceFileHttpFixture(
  baseUrl: string,
  files: ReadonlyMap<string, Fixture>,
) {
  const upstreamOrigin = new URL(baseUrl);
  const server = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((req, res) => {
        const file = files.get(req.url ?? "");
        if (file) {
          res.writeHead(200, {
            "content-type": file.mimeType,
            "content-length": Buffer.byteLength(file.body),
            "x-content-type-options": "nosniff",
            ...(file.filename && {
              "content-disposition": `attachment; filename="${file.filename}"`,
            }),
          });
          res.end(file.body);
          return;
        }
        const upstream = request(
          new URL(req.url ?? "/", upstreamOrigin),
          {
            method: req.method,
            headers: { ...req.headers, host: upstreamOrigin.host },
          },
          (response) => {
            res.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(res);
          },
        );
        upstream.on("error", () => res.destroy());
        res.once("close", () => upstream.destroy());
        req.pipe(upstream);
      }),
  });
  return {
    origin: `http://127.0.0.1:${server.claim.port}`,
    async close() {
      server.listener.closeAllConnections();
      try {
        await server.releaseListener();
      } finally {
        await server.claim.release();
      }
    },
  };
}
