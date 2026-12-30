import fs from "node:fs/promises";
import path from "node:path";
import { aroundEach, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import {
  resolveOutboundAttachmentFromBuffer,
  resolveOutboundAttachmentFromUrl,
} from "./outbound-attachment.js";
import * as webMedia from "./web-media.js";

let state: OpenClawTestState;
aroundEach((runTest) =>
  withOpenClawTestState({ layout: "state-only", label: "outbound-staging" }, async (current) => {
    state = current;
    await runTest();
  }),
);

it.each(["url", "buffer"])(
  "stages %s bytes with their filename, MIME type, and limit",
  async (kind) => {
    const buffer = Buffer.from("%PDF-1.4\n%%EOF\n");
    const source = await state.writeText("report.pdf", buffer.toString());
    using marker = vi.spyOn(webMedia, "markTrustedGeneratedHtmlPath");
    const stage = (maxBytes: number) =>
      kind === "url"
        ? resolveOutboundAttachmentFromUrl(source, maxBytes, { localRoots: [state.stateDir] })
        : resolveOutboundAttachmentFromBuffer(buffer, maxBytes, {
            contentType: "application/pdf",
            filename: "report.pdf",
          });

    const saved = await stage(1024);
    expect(path.dirname(saved.path)).toBe(state.statePath("media", "outbound"));
    expect(path.basename(saved.path)).toMatch(/^report---[a-f0-9-]{36}\.pdf$/);
    expect(saved.contentType).toBe("application/pdf");
    expect(await fs.readFile(saved.path)).toEqual(buffer);
    await expect(stage(buffer.length - 1)).rejects.toThrow(/exceeds .* limit/);
    expect(marker).not.toHaveBeenCalled();
  },
);

it.each(["url", "buffer"] as const)(
  "keeps per-kind video limits through %s staging",
  async (kind) => {
    const source = state.statePath("video.mp4");
    const bytes = Buffer.alloc(6 * 1024 * 1024);
    Buffer.from("0000001c6674797069736f6d0000020069736f6d69736f326d703431", "hex").copy(bytes);
    await fs.writeFile(source, bytes);
    const stage = (buffer: Buffer) =>
      kind === "url"
        ? resolveOutboundAttachmentFromUrl(source, undefined, { localRoots: [state.stateDir] })
        : resolveOutboundAttachmentFromBuffer(buffer, undefined, {
            contentType: "video/mp4",
            filename: "video.mp4",
          });
    const saved = await stage(bytes);
    expect(await fs.readFile(saved.path)).toEqual(bytes);
    const oversized = Buffer.concat([bytes, Buffer.alloc(11 * 1024 * 1024)]);
    await fs.writeFile(source, oversized);
    await expect(stage(oversized)).rejects.toThrow(/16MB/);
  },
);

it("keeps default image optimization for callers with extra options", async () => {
  const source = state.statePath("wide.png");
  const image = createSolidPngBuffer(4096, 16, { r: 255, g: 255, b: 255 });
  await fs.writeFile(source, image);
  const options = { localRoots: [state.stateDir], optimizeImages: false };
  const saved = await resolveOutboundAttachmentFromUrl(source, 1024 * 1024, options);
  expect(saved.contentType).toBe("image/jpeg");
});

it("removes staged HTML and preserves its source when provenance fails", async ({
  onTestFinished,
}) => {
  const workspace = useAutoCleanupTempDirTracker(onTestFinished).make(
    "outbound-html-",
    resolvePreferredOpenClawTmpDir(),
  );
  const source = path.join(workspace, "report.html");
  const html = Buffer.from("<!doctype html><title>report</title>");
  await fs.writeFile(source, html);
  const failure = new Error("marker write failed");
  using marker = vi
    .spyOn(webMedia, "markTrustedGeneratedHtmlPath")
    .mockImplementationOnce(async (file) => {
      expect(await fs.readFile(file)).toEqual(html);
      throw failure;
    });

  await expect(
    resolveOutboundAttachmentFromUrl(source, 1024, {
      mediaAccess: { localRoots: [workspace], readFile: (file) => fs.readFile(file) },
    }),
  ).rejects.toBe(failure);
  expect(marker).toHaveBeenCalledOnce();
  expect(await fs.readdir(state.statePath("media", "outbound"))).toEqual([]);
  expect(await fs.readFile(source)).toEqual(html);
});

it("rejects revoked buffer publication without removing earlier output", async () => {
  let allowed = true;
  const failure = new Error("publication revoked");
  const stage = () =>
    resolveOutboundAttachmentFromBuffer(Buffer.from("hello"), 1024, {
      contentType: "text/plain",
      filename: "note.txt",
      assertCommitAllowed: () => {
        if (!allowed) {
          throw failure;
        }
      },
    });
  const saved = await stage();
  allowed = false;
  await expect(stage()).rejects.toBe(failure);
  expect(await fs.readdir(state.statePath("media", "outbound"))).toEqual([
    path.basename(saved.path),
  ]);
  expect(await fs.readFile(saved.path, "utf8")).toBe("hello");
});
