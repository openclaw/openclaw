import { createServer } from "node:http";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import type { SynologyHostedMediaUrl } from "./outbound-media.js";

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("openclaw/plugin-sdk/runtime-env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-env")>()),
  createSubsystemLogger: () => ({ warn }),
}));
const { sendMessage, sendHostedFileUrl } = await import("./client.js");

async function endpoint(status: number, body: unknown) {
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    request.resume();
    response.writeHead(status, { "content-type": "application/json" });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  const port = await listenOnLoopback(server);
  onTestFinished(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  return {
    url: `http://127.0.0.1:${port}/webapi/entry.cgi?method=incoming&token=fixture-private-token`,
    requests: () => requests,
  };
}

beforeEach(() => vi.clearAllMocks());

for (const mode of ["text", "file"] as const) {
  describe(`Synology ${mode} refusal diagnostics`, () => {
    async function send(url: string) {
      return mode === "text"
        ? await sendMessage(url, "fixture-private-message", "1")
        : await sendHostedFileUrl(
            url,
            "https://example.invalid/file.png" as SynologyHostedMediaUrl,
            "1",
            false,
            undefined,
            "fixture-private-caption",
          );
    }

    it.each([
      { status: 401, code: 102 },
      { status: 404, code: 0 },
      { status: 500, code: 105 },
      { status: 200, code: 102 },
    ])(
      "logs only status/code once for $status/$code without changing the result",
      async ({ status, code }) => {
        const fixture = await endpoint(status, {
          success: false,
          error: { code, message: "fixture-private-provider-text" },
        });
        const result = await send(fixture.url);
        expect(result).toEqual(
          mode === "text" ? false : { status: status >= 500 ? "indeterminate" : "rejected" },
        );
        expect(fixture.requests()).toBe(1);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          `Synology Chat send response: HTTP ${status}, API error code ${code}.`,
        );
        expect(JSON.stringify(warn.mock.calls)).not.toMatch(/fixture-private|https?:/);
      },
    );

    it.each([{ success: true, data: { succ: { user_id_post_map: { "1": 7 } } } }, "{"])(
      "keeps accepted and legacy unparseable HTTP 200 results without a false warning",
      async (body) => {
        const fixture = await endpoint(200, body);
        const result = await send(fixture.url);
        expect(result).toEqual(
          mode === "text"
            ? { messageIds: typeof body === "string" ? [] : ["7"] }
            : { status: "accepted", ...(typeof body !== "string" && { messageId: "7" }) },
        );
        expect(fixture.requests()).toBe(1);
        expect(warn).not.toHaveBeenCalled();
      },
    );
  });
}
