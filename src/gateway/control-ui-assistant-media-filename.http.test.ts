import fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { saveMediaBuffer } from "../media/store.js";
import { buildAssistantMediaContentDisposition } from "./assistant-media-content-disposition.js";
import { handleControlUiAssistantMediaRequest } from "./control-ui-assistant-media-http.js";
import { makeMockHttpResponse } from "./test-http-response.js";

describe("inbound attachment download filenames", () => {
  beforeEach(() => setRuntimeConfigSnapshot({}));
  afterEach(clearRuntimeConfigSnapshot);

  it.each([
    { hint: undefined, expected: "café_雪.txt" },
    { hint: "../folder\\café 雪 🦞\r\n.txt", expected: "café 雪 🦞__.txt" },
    { hint: "..", expected: "café_雪.txt" },
  ])("serves inbound media with filename hint $hint", async ({ hint, expected }) => {
    const bytes = Buffer.from("café|雪|🦞\r\n139+241=380\r\n");
    const saved = await saveMediaBuffer(
      bytes,
      "text/plain",
      "inbound",
      undefined,
      "café 雪 🦞.txt",
    );
    const params = new URLSearchParams({
      source: `media://inbound/${saved.id}`,
    });
    if (hint !== undefined) {
      params.set("filename", hint);
    }
    try {
      const { res } = makeMockHttpResponse();
      res.req.url = `/__openclaw__/assistant-media?${params}`;
      res.req.method = "GET";
      res.req.headers.authorization = "Bearer test-token";
      Object.defineProperty(res.req.socket, "remoteAddress", { value: "127.0.0.1" });
      const handled = await handleControlUiAssistantMediaRequest(res.req, res, {
        auth: { mode: "token", token: "test-token", allowTailscale: false },
      });
      expect(handled).toBe(true);
      expect(res.statusCode).toBe(200);
      expect(res["setHeader"]).toHaveBeenCalledWith(
        "Content-Disposition",
        buildAssistantMediaContentDisposition(expected, "text/plain"),
      );
    } finally {
      await fs.rm(saved.path, { force: true });
    }
  });
});
