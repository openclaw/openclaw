import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { prepareAttachment } from "../media/attachment-processor.runtime.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { MediaAttachmentCache } from "./attachments.cache.js";
import { extractFileContext, renderInboundDocumentContext } from "./file-context.js";
import { resolveFileExtractionLimits } from "./file-extraction-limits.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const legacyText = "Café notes: résumé et météo pour demain.";
function prepareText(mime: string, encoding: BufferEncoding = "latin1") {
  return prepareAttachment({
    base64: Buffer.from(legacyText, encoding).toString("base64"),
    label: "notes.txt",
    mime,
  });
}

async function localDocument(text: string | Buffer, name: string, mime: string, named = false) {
  const workspaceDir = tempDirs.make("openclaw-document-context-");
  const mediaPath = path.join(workspaceDir, name);
  await fs.writeFile(mediaPath, text);
  const ctx: MsgContext = {
    media: [{ path: mediaPath, contentType: mime, ...(named ? { fileName: name } : {}) }],
  };
  return { ctx, workspaceDir, cfg: {} };
}

describe("remote document charset", () => {
  const cyrillic = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x20, 0x88]);
  const transportCharset = "text/plain; charset=windows-1251";
  const cases: [string, string | undefined, string][] = [
    ["transport charset", undefined, "Привет €"],
    ["channel type without charset", "text/plain", "Привет €"],
    ["channel charset precedence", "text/plain; charset=windows-1252", "Ïðèâåò ˆ"],
  ];
  let fixture: Awaited<ReturnType<typeof reserveTestPortListener<ReturnType<typeof createServer>>>>;

  beforeAll(async () => {
    fixture = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((_request, response) => {
          response.writeHead(200, { "Content-Type": transportCharset });
          response.end(cyrillic);
        }),
    });
  });

  afterAll(async () => {
    fixture.listener.closeAllConnections();
    try {
      await fixture.releaseListener();
    } finally {
      await fixture.claim.release();
    }
  });

  it.each(cases)(
    "decodes %s through the real remote attachment owner",
    async (_name, mime, expected) => {
      const attachment = {
        index: 0,
        url: `http://127.0.0.1:${fixture.claim.port}/notes.txt`,
        mime,
      };
      const cache = new MediaAttachmentCache([attachment], {
        includeDefaultLocalPathRoots: false,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      try {
        const result = await extractFileContext({
          attachments: [attachment],
          cache,
          cfg: {},
          limits: resolveFileExtractionLimits({}),
          selfServePathsEnabled: false,
        });
        expect(result.blocks).toHaveLength(1);
        expect(result.blocks[0]?.text).toContain(`\n${expected}\n</file>`);
      } finally {
        await cache.cleanup();
      }
    },
  );
});

describe("renderInboundDocumentContext", () => {
  it("keeps extracting a text/plain .patch under a text/plain allowlist", async () => {
    const diff = "diff --git a/a.ts b/a.ts\n-old\n+new\n";
    const params = await localDocument(diff, "fix.patch", "text/plain", true);
    const context = await renderInboundDocumentContext({
      ...params,
      cfg: {
        gateway: {
          http: { endpoints: { responses: { files: { allowedMimes: ["text/plain"] } } } },
        },
      },
    });

    expect(context.text).toContain(diff);
  });

  it.each(["", " Application/Octet-Stream; charset=binary "])(
    "retains inferred legacy encoding through prepared content type %j",
    async (mime) => {
      const prepared = await prepareText(mime);
      const context = await renderInboundDocumentContext(
        await localDocument(Buffer.from(legacyText, "latin1"), "notes.txt", prepared.mime, true),
      );

      expect(prepared.mime).toBe("text/plain; charset=windows-1252");
      expect(context.text).toContain(legacyText);
    },
  );

  it.each([
    ["utf8", ""],
    ["latin1", "text/plain"],
    ["latin1", "text/plain; charset=utf-8"],
  ] as const)("keeps prepared MIME for %s with %s", async (encoding, mime) => {
    expect(await prepareText(mime, encoding)).toMatchObject({ mime: "text/plain" });
  });

  it.each<[string, number | undefined, string, boolean]>([
    ["document body for the steered run", undefined, "document body for the steered run", false],
    ["document body for the steered run", 13, "document body", true],
    ["雪🙂!", 4, "雪🙂!", false],
    ["雪🙂!tail", 4, "雪🙂!", true],
    ["雪🙂tail", 2, "雪", true],
    ["not empty", 0, "", true],
    ["    first()\n    second()\n", undefined, "    first()\n    second()", false],
  ])("renders %s at %s without mutation", async (text, maxChars, expected, truncated) => {
    const params = await localDocument(text, "steer-note.txt", "text/plain");
    const original = structuredClone(params.ctx);

    const context = await renderInboundDocumentContext({ ...params, maxChars });

    expect(context.text).toContain('<file name="steer-note.txt" mime="text/plain">');
    expect(context.text).toContain(`${expected}\n</file>`);
    expect(context.text).not.toContain("\uFFFD");
    if (!truncated) {
      expect(context.text).not.toContain("[Partial document:");
    } else {
      expect(context.text).toContain("[Partial document: text truncated.]");
      expect(context.text).not.toContain("for the steered run");
      expect(context.text.indexOf("[Partial document:")).toBeLessThan(
        context.text.indexOf(`${expected}\n</file>`),
      );
    }
    expect(context.images).toEqual([]);
    expect(params.ctx).toEqual(original);
  });

  it("classifies a file over maxBytes as too-large instead of a read failure", async () => {
    const workspaceDir = tempDirs.make("openclaw-document-context-");
    const mediaPath = path.join(workspaceDir, "oversized.pdf");
    await fs.writeFile(mediaPath, Buffer.alloc(2 * 1024 * 1024, 0x20));

    const oversized = await renderInboundDocumentContext({
      ctx: {
        Body: "see attached",
        media: [{ path: mediaPath, contentType: "application/pdf" }],
      },
      cfg: {
        gateway: { http: { endpoints: { responses: { files: { maxBytes: 1024 * 1024 } } } } },
      },
      workspaceDir,
    });
    expect(oversized.text).toContain(
      "[Attachment too large for inline extraction (inline limit 1 MiB)]",
    );
    expect(oversized.text).not.toContain("[Attachment could not be read]");

    const subMib = await renderInboundDocumentContext({
      ctx: {
        Body: "see attached",
        media: [{ path: mediaPath, contentType: "application/pdf" }],
      },
      cfg: {
        gateway: { http: { endpoints: { responses: { files: { maxBytes: 512 * 1024 } } } } },
      },
      workspaceDir,
    });
    expect(subMib.text).toContain(
      "[Attachment too large for inline extraction (inline limit 512 KiB)]",
    );

    const nonRoundCapPath = path.join(workspaceDir, "over-decimal-cap.pdf");
    await fs.writeFile(nonRoundCapPath, Buffer.alloc(5_020_000, 0x20));
    const nonRoundCap = await renderInboundDocumentContext({
      ctx: {
        Body: "see attached",
        media: [{ path: nonRoundCapPath, contentType: "application/pdf" }],
      },
      cfg: {
        gateway: { http: { endpoints: { responses: { files: { maxBytes: 5_000_000 } } } } },
      },
      workspaceDir,
    });
    expect(nonRoundCap.text).toContain(
      "[Attachment too large for inline extraction (inline limit 5000000 bytes)]",
    );
    expect(nonRoundCap.text).not.toContain("4.8 MiB");
    expect(nonRoundCap.text).not.toContain("[Attachment could not be read]");

    const missing = await renderInboundDocumentContext({
      ctx: {
        Body: "see attached",
        media: [{ path: path.join(workspaceDir, "missing.pdf"), contentType: "application/pdf" }],
      },
      cfg: {},
      workspaceDir,
    });
    expect(missing.text).toContain("[Attachment could not be read]");
  });
});
