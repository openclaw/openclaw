import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as globals from "../../globals.js";
import { FsSafeError } from "../../infra/fs-safe.js";
import { collectReplyMediaEntries } from "../../infra/outbound/reply-media-entries.js";
import { HostReadMediaTypeError, LocalMediaAccessError } from "../../media/local-media-access.js";
import { captureEnv, setTestEnvValue } from "../../test-utils/env.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyMediaAttachment,
  type ReplyPayload,
} from "../reply-payload.js";

const ensureSandboxWorkspaceForSession = vi.hoisted(() => vi.fn());
const resolveOutboundAttachmentFromUrl = vi.hoisted(() => vi.fn());
const resolveAgentScopedHostOutboundMediaAccess = vi.hoisted(() => vi.fn());
const stateDirEnvSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);

vi.mock("../../agents/sandbox/context.js", async () => ({
  ...(await vi.importActual<typeof import("../../agents/sandbox/context.js")>(
    "../../agents/sandbox/context.js",
  )),
  ensureSandboxWorkspaceForSession,
}));

vi.mock("../../media/outbound-attachment.js", () => ({
  resolveOutboundAttachmentFromUrl,
}));

vi.mock("../../media/read-capability.js", () => ({
  resolveAgentScopedHostOutboundMediaAccess,
}));

import { normalizeReplyPayloadDirectives } from "./reply-delivery.js";
import { parseReplyDirectives } from "./reply-directives.js";
import {
  applyPreparedReplyMedia,
  createReplyMediaPathNormalizer,
  createReplyMediaSourcePreparer,
  prepareReplyPayloadMedia,
} from "./reply-media-paths.js";

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${label} was not an object`);
  }
  return value;
}

function expectMedia(result: ReplyPayload, mediaUrl: string, mediaUrls = [mediaUrl]): void {
  expect([result.mediaUrl, result.mediaUrls]).toEqual([mediaUrl, mediaUrls]);
}

function expectNoMedia(result: ReplyPayload): void {
  expect([result.mediaUrl, result.mediaUrls]).toEqual([undefined, undefined]);
}

function expectOutboundAttachmentCall(
  index: number,
  mediaUrl: string,
  mediaMaxBytes = 5 * 1024 * 1024,
): Record<string, unknown> {
  const call = resolveOutboundAttachmentFromUrl.mock.calls[index] as unknown[] | undefined;
  if (!call) {
    throw new Error(`missing outbound attachment call ${index + 1}`);
  }
  expect(call[0]).toBe(mediaUrl);
  expect(call[1]).toBe(mediaMaxBytes);
  return requireRecord(call[2], "outbound attachment options");
}

type NormalizerOptions = Parameters<typeof createReplyMediaPathNormalizer>[0];
const sandboxWorkspace = {
  workspaceDir: "/tmp/sandboxes/session-1",
  containerWorkdir: "/workspace",
};

function createTestReplyMediaNormalizer(overrides: Partial<NormalizerOptions> = {}) {
  return createReplyMediaPathNormalizer({
    cfg: {},
    sessionKey: "session-key",
    workspaceDir: "/tmp/agent-workspace",
    ...overrides,
  });
}

const normalizeMedia = (mediaUrls: string[], options?: Partial<NormalizerOptions>) =>
  createTestReplyMediaNormalizer(options)({ mediaUrls });

beforeEach(() => {
  ensureSandboxWorkspaceForSession.mockReset().mockResolvedValue(null);
  resolveOutboundAttachmentFromUrl.mockReset().mockImplementation(async (mediaUrl: string) => ({
    path: path.join("/tmp/outbound-media", path.basename(mediaUrl.replace(/^file:\/\//i, ""))),
    contentType: mediaUrl.endsWith(".mp3") ? "audio/mpeg" : "image/png",
  }));
  resolveAgentScopedHostOutboundMediaAccess
    .mockReset()
    .mockImplementation(({ workspaceDir }: { workspaceDir?: string }) => ({
      workspaceDir,
      localRoots: workspaceDir ? [workspaceDir] : undefined,
      readFile: async () => Buffer.from("image"),
    }));
});

afterEach(() => {
  stateDirEnvSnapshot.restore();
  vi.restoreAllMocks();
});

it("stages workspace-relative media and preserves reply metadata", async () => {
  const mirror = {
    sessionKey: "main",
    text: "Here is the image",
    mediaUrls: ["./out/photo.png"],
    idempotencyKey: "source-reply:0",
  };
  const payload = setReplyPayloadMetadata(
    { text: mirror.text, mediaUrls: ["./out/photo.png"] },
    { sourceReplyTranscriptMirror: mirror },
  );
  const expectedMirror = structuredClone(mirror);
  const result = await createTestReplyMediaNormalizer()(payload);
  expect(result).not.toBe(payload);
  expect(getReplyPayloadMetadata(result)?.sourceReplyTranscriptMirror).toEqual(expectedMirror);
  expectMedia(result, "/tmp/outbound-media/photo.png");
  const options = expectOutboundAttachmentCall(
    0,
    path.join("/tmp/agent-workspace", "out", "photo.png"),
  );
  const mediaAccess = requireRecord(options.mediaAccess, "media access");
  expect(mediaAccess.workspaceDir).toBe("/tmp/agent-workspace");
  expect(result.trustedLocalMedia).toBe(true);
  expect(result.attachments).toEqual([
    { name: "photo.png", mimeType: "image/png", trustedLocalMedia: true },
  ]);
});

function stageReply(payload: ReplyPayload) {
  const parsed = normalizeReplyPayloadDirectives({ payload, parseMode: "auto" });
  return createTestReplyMediaNormalizer()(parsed.payload);
}

const ambiguousSource = "art/cover other/detail.png";
const missingSource = new LocalMediaAccessError("not-found", "missing test fixture");
const blockedSource = new HostReadMediaTypeError("blocked test fixture");

function provideWorkspaceFiles(...files: string[]) {
  const paths = new Set(files.map((file) => path.join("/tmp/agent-workspace", file)));
  resolveOutboundAttachmentFromUrl.mockImplementation(async (source: string) => {
    if (!paths.has(source)) {
      throw missingSource;
    }
    return {
      path: path.join("/tmp/outbound-media", path.basename(source)),
      contentType: source.endsWith(".png") ? "image/png" : "application/pdf",
    };
  });
}

it.each([
  "reports/Quarterly reports/summary.pdf",
  "reports/v1.2 Draft/summary.pdf",
  "reports/Q4.final Draft/summary.pdf",
  "reports/2026.pdf Draft/summary.pdf",
  "reports/Quarterly Finance/2026.final Draft/summary.pdf",
])("stages %s when none of its individual references exist", async (source) => {
  const parts = source.split(" ");
  provideWorkspaceFiles(source);
  const result = await stageReply({ text: `Ready\nMEDIA:${source}` });
  expect(result.text).toBe("Ready");
  expectMedia(result, path.join("/tmp/outbound-media", "summary.pdf"));
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toBeUndefined();
  expectOutboundAttachmentCall(parts.length, path.join("/tmp/agent-workspace", source));
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(parts.length + 1);
});

it.each([true, false])("stages the list and its quoted file (quoted first: %s)", async (first) => {
  const lines = [`MEDIA:${ambiguousSource}`, `MEDIA:"${ambiguousSource}"`];
  resolveOutboundAttachmentFromUrl.mockImplementation(async (source: string) => ({
    path: path.join(
      "/tmp/outbound-media",
      source.endsWith(ambiguousSource) ? "whole.png" : path.basename(source),
    ),
    contentType: "image/png",
  }));
  const result = await stageReply({ text: (first ? lines.toReversed() : lines).join("\n") });
  const parts = ["cover", "detail.png"];
  const names = first ? ["whole.png", ...parts] : [...parts, "whole.png"];
  expect(result.mediaUrls).toEqual(names.map((name) => path.join("/tmp/outbound-media", name)));
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(3);
});

const reportPrefix = "reports/Quarterly Finance/2026.pdf";
const reportPath = `${reportPrefix} Draft/summary.pdf`;

it.each([
  { files: ["Year End/report.pdf", "First Album/photo.png"], reads: 4 },
  { files: ["Year End/report.pdf", "other/photo.png"], reads: 3 },
  { files: ["Year End/report.pdf", "other/photo.png", "Family  Trip Album/cover.png"], reads: 5 },
])("keeps leading folder words for separate workspace files ($#)", async ({ files, reads }) => {
  provideWorkspaceFiles(...files);
  const result = await stageReply({ text: `Ready\nMEDIA:${files.join(" ")}\nDone` });
  expect(result.text).toBe("Ready\nDone");
  expect(result.mediaUrls).toEqual(
    files.map((file) => path.join("/tmp/outbound-media", path.basename(file))),
  );
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toBeUndefined();
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(reads);
});

it("keeps caption words on shorter references and stops at a denied read", async () => {
  const first = "End/report.pdf";
  const second = "Album/photo.png";
  provideWorkspaceFiles(first, second);
  const text = `Ready\nMEDIA:Year ${first} First ${second}\nDone`;
  expect((await stageReply({ text })).text).toBe("Ready\nYear First\nDone");
  resolveOutboundAttachmentFromUrl.mockRejectedValueOnce(blockedSource);
  const result = await stageReply({ text });
  expectMedia(result, path.join("/tmp/outbound-media", "photo.png"));
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toMatchObject([
    { code: "unsupported-format", label: "report.pdf" },
  ]);
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(4);
});

it.each([true, false])("keeps intervening words only for a list (%s)", async (list) => {
  const first = "reports/2026.pdf";
  const second = "Draft/summary.pdf";
  const full = `${first} Final ${second}`;
  provideWorkspaceFiles(...(list ? [first, second, full] : [full]));
  const result = await stageReply({ text: `Ready\nMEDIA:${full}\nDone` });
  expect(result.text).toBe(list ? "Ready\nFinal\nDone" : "Ready\nDone");
  const files = list ? [first, second] : [full];
  expect(result.mediaUrls).toEqual(
    files.map((file) => path.join("/tmp/outbound-media", path.basename(file))),
  );
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(list ? 2 : 3);
});

it.each([true, false])("restores words only inside an expanded prefix (%s)", async (list) => {
  const prefix = "art/cover and other/one.png";
  const files = [...(list ? ["art/cover", "other/one.png"] : [prefix]), "third/two.png"];
  provideWorkspaceFiles(...files);
  const result = await stageReply({ text: `Ready\nMEDIA:${prefix} third/two.png` });
  expect(result.text).toBe(list ? "Ready\nand" : "Ready");
  expect(result.mediaUrls).toEqual(
    files.map((file) => path.join("/tmp/outbound-media", path.basename(file))),
  );
});

it("keeps a word in the filename when another list shares its first path", async () => {
  const joined = "art/one.png and other/two.png";
  provideWorkspaceFiles(joined, "other/three.png");
  const result = await stageReply({
    text: `Ready\nMEDIA:${joined}\nMEDIA:art/one.png or other/three.png`,
  });
  expect(result.text).toMatch(/^Ready\nor\n/);
  expect(result.mediaUrls).toEqual([
    "/tmp/outbound-media/two.png",
    "/tmp/outbound-media/three.png",
  ]);
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toMatchObject([
    { code: "file-not-found" },
  ]);
});

it("restores list text without repeating extracted images or reply tags", async () => {
  provideWorkspaceFiles("art/one.png", "other/two.png");
  const { payload } = normalizeReplyPayloadDirectives({
    payload: {
      text: [
        "[[reply_to_current]] Ready",
        "MEDIA:art/one.png and other/two.png",
        "![chart](https://example.com/chart.png)",
        "Done",
      ].join("\n"),
    },
    extractMarkdownImages: true,
  });
  const result = await createTestReplyMediaNormalizer()(payload);
  expect(result.text).toBe("Ready\nand\nDone");
  expect(result.replyToCurrent).toBe(true);
  expect(result.mediaUrls).toHaveLength(3);
});

it("keeps a replacement caption when the original list is staged", async () => {
  provideWorkspaceFiles("art/one.png", "other/two.png");
  const { payload } = normalizeReplyPayloadDirectives({
    payload: { text: "Ready\nMEDIA:art/one.png and other/two.png" },
  });
  payload.text = "Edited";
  const result = await createTestReplyMediaNormalizer()(payload);
  expect(result.text).toBe("Edited");
});

it("tries a path containing a recognized suffix only after the shorter list is absent", async () => {
  provideWorkspaceFiles(reportPath);
  const result = await stageReply({ text: `MEDIA:${reportPath}` });
  expectMedia(result, path.join("/tmp/outbound-media", "summary.pdf"));
  expectOutboundAttachmentCall(3, path.join("/tmp/agent-workspace", reportPrefix));
  expectOutboundAttachmentCall(4, path.join("/tmp/agent-workspace", reportPath));
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toBeUndefined();
});

it.each([
  [reportPrefix, "Draft/summary.pdf"],
  ["reports/Quarterly Finance/2026.final Draft/summary.pdf", "art/next.png"],
])("keeps a readable spaced file %s before another attachment", async (first, second) => {
  const source = `${first} ${second}`;
  provideWorkspaceFiles(first, second, source);
  const result = await stageReply({ text: `MEDIA:${source}` });
  expect(result.mediaUrls).toEqual(
    [first, second].map((file) => path.join("/tmp/outbound-media", path.basename(file))),
  );
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(source.split(" ").length + 1);
});

it("keeps the spaced first file as a candidate when the whole line is also quoted", () => {
  const second = "Draft/summary.pdf";
  const parsed = parseReplyDirectives(`MEDIA:${reportPath}\nMEDIA:"${reportPath}"`);
  expect(parsed.mediaUrls).toEqual([reportPrefix, second, reportPath]);
  expect(parsed.relativeMediaSplits?.get(reportPrefix)?.parts).toEqual(reportPrefix.split(" "));
});

it("does not read the longer path after an access denial on the shorter one", async () => {
  resolveOutboundAttachmentFromUrl
    .mockRejectedValueOnce(missingSource)
    .mockRejectedValueOnce(missingSource)
    .mockRejectedValueOnce(missingSource)
    .mockRejectedValueOnce(new LocalMediaAccessError("path-not-allowed", "denied"));
  const result = await stageReply({ text: `MEDIA:${reportPath}` });
  expectNoMedia(result);
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(4);
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toMatchObject([
    { code: "delivery-failed" },
    { code: "file-not-found" },
  ]);
});

it.each([
  new FsSafeError("not-file", "directory"),
  new LocalMediaAccessError("not-file", "directory"),
])("stages a spaced report when a fragment is a directory (%#)", async (error) => {
  const source = "reports/Quarterly Finance/summary.pdf";
  provideWorkspaceFiles(source);
  resolveOutboundAttachmentFromUrl.mockRejectedValueOnce(error);
  const result = await stageReply({ text: `MEDIA:${source}` });
  expectMedia(result, path.join("/tmp/outbound-media", "summary.pdf"));
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toBeUndefined();
  expectOutboundAttachmentCall(0, path.join("/tmp/agent-workspace", "reports/Quarterly"));
  expectOutboundAttachmentCall(2, path.join("/tmp/agent-workspace", source));
});

it("stages a report with a spaced filename when its two path fragments are absent", async () => {
  const source = "reports/Sample Folder/Sample Report.pdf";
  provideWorkspaceFiles(source);
  const result = await stageReply({ text: `Ready\nMEDIA:${source}` });
  expectMedia(result, path.join("/tmp/outbound-media", "Sample Report.pdf"));
  expectOutboundAttachmentCall(2, path.join("/tmp/agent-workspace", source));
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(3);
});

it.each(["other/detail.png", "other/First Album/detail.png"])(
  "keeps a file before %s separate",
  async (second) => {
    provideWorkspaceFiles("art/cover.png", second);
    const result = await stageReply({ text: `Ready\nMEDIA:art/cover.png ${second}` });
    expect(result.text).toBe("Ready");
    expect(result.mediaUrls).toEqual([
      path.join("/tmp/outbound-media", "cover.png"),
      path.join("/tmp/outbound-media", "detail.png"),
    ]);
    const calls = second.includes(" ") ? 4 : 2;
    expectOutboundAttachmentCall(calls - 1, path.join("/tmp/agent-workspace", second));
    expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(calls);
  },
);

it.each([
  'MEDIA:"art/cover.png" "other/detail.png"',
  "MEDIA:art/cover.png\nMEDIA:other/detail.png",
])("does not join two explicitly separate missing files in %s", async (text) => {
  resolveOutboundAttachmentFromUrl
    .mockRejectedValueOnce(missingSource)
    .mockRejectedValueOnce(missingSource);
  const result = await stageReply({ text: `Ready\n${text}` });
  expectNoMedia(result);
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(2);
});

it("keeps an explicit source intact when another reply in the batch can split it", async () => {
  const explicit = { mediaUrls: [ambiguousSource] };
  const { payload } = normalizeReplyPayloadDirectives({
    payload: { text: `MEDIA:${ambiguousSource}` },
  });
  const prepared = await prepareReplyPayloadMedia(
    [explicit, payload],
    createReplyMediaSourcePreparer({ cfg: {}, workspaceDir: "/tmp/agent-workspace" }),
  );
  expectMedia(
    applyPreparedReplyMedia(explicit, prepared),
    path.join("/tmp/outbound-media", "detail.png"),
  );
  expect(applyPreparedReplyMedia(payload, prepared).mediaUrls).toHaveLength(2);
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(3);
});

it("never includes an unprepared part from a partial batch", () => {
  const { payload } = normalizeReplyPayloadDirectives({
    payload: { text: `MEDIA:${ambiguousSource}` },
  });
  const cover = path.join("/tmp/outbound-media", "cover");
  const result = applyPreparedReplyMedia(payload, [
    { source: "art/cover", outcome: { mediaUrl: cover, trustedLocalMedia: true } },
  ]);
  expectMedia(result, cover);
});

it("reuses an attachment already prepared for another reply in the batch", async () => {
  const { payload } = normalizeReplyPayloadDirectives({
    payload: { text: `MEDIA:${ambiguousSource}` },
  });
  const cover = { mediaUrls: ["art/cover"] };
  const prepared = await prepareReplyPayloadMedia(
    [payload, cover],
    createReplyMediaSourcePreparer({ cfg: {}, workspaceDir: "/tmp/agent-workspace" }),
  );
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(2);
  const stagedCover = path.join("/tmp/outbound-media", "cover");
  expectMedia(applyPreparedReplyMedia(cover, prepared), stagedCover);
  expect(applyPreparedReplyMedia(payload, prepared).mediaUrls).toEqual([
    stagedCover,
    path.join("/tmp/outbound-media", "detail.png"),
  ]);
});

it("delivers both original files in order even when the joined path is readable", async () => {
  const source = "art/cover.draft other/detail.png";
  provideWorkspaceFiles("art/cover.draft", "other/detail.png", source);
  const result = await stageReply({ text: `Ready\nMEDIA:${source}` });
  expect(result.text).toBe("Ready");
  expectOutboundAttachmentCall(0, path.join("/tmp/agent-workspace", "art/cover.draft"));
  expectOutboundAttachmentCall(1, path.join("/tmp/agent-workspace", "other/detail.png"));
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(2);
  const cover = path.join("/tmp/outbound-media", "cover.draft");
  expectMedia(result, cover, [cover, path.join("/tmp/outbound-media", "detail.png")]);
  const entries = collectReplyMediaEntries(result, result.mediaUrls);
  expect(entries.map(({ attachment }) => attachment?.name)).toEqual(["cover.draft", "detail.png"]);
  for (const entry of entries) {
    expect(entry.sourceUrls).toContain(source);
  }
});

it("keeps a readable attachment and reports its missing sibling without substitution", async () => {
  resolveOutboundAttachmentFromUrl.mockRejectedValueOnce(missingSource);
  const result = await stageReply({ text: `MEDIA:${ambiguousSource}` });
  expectMedia(result, path.join("/tmp/outbound-media", "detail.png"));
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toMatchObject([
    { code: "file-not-found" },
  ]);
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(2);
});

it.each([
  [blockedSource, "unsupported-format"],
  [new LocalMediaAccessError("path-not-allowed", "denied"), "delivery-failed"],
  [new FsSafeError("symlink", "blocked link"), "delivery-failed"],
])("does not try a joined path after a blocked read (%#)", async (error, code) => {
  resolveOutboundAttachmentFromUrl
    .mockRejectedValueOnce(missingSource)
    .mockRejectedValueOnce(error);
  const result = await stageReply({ text: `MEDIA:${ambiguousSource}` });
  expectNoMedia(result);
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toMatchObject([
    { code: "file-not-found" },
    { code },
  ]);
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(2);
});

it("only reports the joined file error if every individual reference was absent", async () => {
  resolveOutboundAttachmentFromUrl
    .mockRejectedValueOnce(missingSource)
    .mockRejectedValueOnce(missingSource)
    .mockRejectedValueOnce(blockedSource);
  const result = await stageReply({ text: `MEDIA:${ambiguousSource}` });
  expectNoMedia(result);
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toMatchObject([
    { code: "unsupported-format" },
  ]);
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(3);
});

it.each<[string, ReplyPayload, Error, string]>([
  ["quoted path", { text: `MEDIA:"${ambiguousSource}"` }, missingSource, "file-not-found"],
  ["structured path", { mediaUrls: [ambiguousSource] }, missingSource, "file-not-found"],
  [
    "explicit path repeated in text",
    { text: `MEDIA:${ambiguousSource}`, mediaUrls: [ambiguousSource] },
    missingSource,
    "file-not-found",
  ],
  ["blocked quote", { text: `MEDIA:"${ambiguousSource}"` }, blockedSource, "unsupported-format"],
])("does not retry fragments of a %s", async (_name, payload, error, code) => {
  resolveOutboundAttachmentFromUrl.mockRejectedValueOnce(error);
  const result = await stageReply(payload);
  expectNoMedia(result);
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toMatchObject([{ code }]);
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(1);
  expectOutboundAttachmentCall(0, path.join("/tmp/agent-workspace", ambiguousSource));
});

it("stages encoded file URL directives without allowing raw host file URLs", async () => {
  const workspaceDir = path.resolve("agent-workspace");
  const fileName = "café 100% image.png";
  const filePath = path.join(workspaceDir, fileName);
  const fileUrl = pathToFileURL(filePath).href;
  const normalize = createReplyMediaPathNormalizer({ cfg: {}, workspaceDir });

  const result = await normalize(parseReplyDirectives(`Caption\nMEDIA:${fileUrl}`));

  const stagedPath = path.join("/tmp/outbound-media", fileName);
  expectMedia(result, stagedPath, [stagedPath]);
  expect(result.text).toBe("Caption");
  expectOutboundAttachmentCall(0, filePath);

  expectNoMedia(await normalize({ mediaUrls: [fileUrl] }));
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(1);
});

it("does not grant local-media trust to remote-only replies", async () => {
  const result = await normalizeMedia(["https://example.com/voice.mp3"]);
  expect(result.trustedLocalMedia).toBeUndefined();
});

it("maps a custom backend workdir to the host sandbox workspace before staging", async () => {
  const containerWorkdir = "/remote/agent";
  ensureSandboxWorkspaceForSession.mockResolvedValue({ ...sandboxWorkspace, containerWorkdir });
  const fileUrl = `file://${containerWorkdir}/screens/final%20image.png`;
  const result = await normalizeMedia(
    ["./out/photo.png", fileUrl, ...(parseReplyDirectives(`MEDIA:${fileUrl}`).mediaUrls ?? [])],
    { agentId: "finance" },
  );

  expect(ensureSandboxWorkspaceForSession).toHaveBeenCalledWith(
    expect.objectContaining({ agentId: "finance" }),
    undefined,
  );
  expectMedia(result, "/tmp/outbound-media/photo.png", [
    "/tmp/outbound-media/photo.png",
    "/tmp/outbound-media/final image.png",
  ]);
  expectOutboundAttachmentCall(0, path.join("/tmp/sandboxes/session-1", "out", "photo.png"));
  expectOutboundAttachmentCall(
    1,
    path.join("/tmp/sandboxes/session-1", "screens", "final image.png"),
  );
  expect(resolveAgentScopedHostOutboundMediaAccess).toHaveBeenCalledWith(
    expect.objectContaining({ sessionWorkspaceDir: "/tmp/sandboxes/session-1" }),
  );
});

it("maps explicitly supplied backend workdirs without rediscovering the sandbox", async () => {
  const result = await normalizeMedia(["/sandbox/screens/final.png"], {
    sandboxRoot: "/tmp/sandboxes/session-1",
    sandboxContainerWorkdir: "/sandbox",
  });

  expectMedia(result, "/tmp/outbound-media/final.png");
  expectOutboundAttachmentCall(0, path.join("/tmp/sandboxes/session-1", "screens", "final.png"));
  expect(ensureSandboxWorkspaceForSession).not.toHaveBeenCalled();
});

it("drops sandbox-mapped media when staging fails instead of retrying the workspace fallback", async () => {
  ensureSandboxWorkspaceForSession.mockResolvedValue(sandboxWorkspace);
  resolveOutboundAttachmentFromUrl.mockRejectedValueOnce(new Error("media too large"));
  const result = await normalizeMedia(["./out/photo.png"]);
  expectNoMedia(result);
  expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(1);
  expectOutboundAttachmentCall(0, path.join("/tmp/sandboxes/session-1", "out", "photo.png"));
  expect(result.text).toBe("⚠️ photo.png: Delivery failed. Try again.");
});

it.each<
  [
    string,
    string,
    (typeof sandboxWorkspace & { workspaceAccess?: "none" })?,
    Partial<NormalizerOptions>?,
  ]
>([
  ["host file URL with sandbox", "file:///Users/peter/Documents/report.pdf", sandboxWorkspace],
  [
    "unmapped absolute host path",
    "/Users/peter/Documents/report.pdf",
    sandboxWorkspace,
    { cfg: { tools: { fs: { workspaceOnly: false } } } },
  ],
  [
    "unmounted host workspace",
    "/Users/peter/.openclaw/workspace/reports/screenshot.png",
    { ...sandboxWorkspace, workspaceAccess: "none" },
    { workspaceDir: "/Users/peter/.openclaw/workspace" },
  ],
  ["workspace traversal", "../../etc/passwd"],
  ["sandbox traversal", "../../etc/passwd", sandboxWorkspace],
])("rejects %s before attachment loading", async (_name, mediaUrl, sandbox, options) => {
  ensureSandboxWorkspaceForSession.mockResolvedValue(sandbox ?? null);
  const result = await normalizeMedia([mediaUrl], options);
  expectNoMedia(result);
  expect(resolveOutboundAttachmentFromUrl).not.toHaveBeenCalled();
});

it("stages media using mounted workspace before sandbox mapping", async () => {
  const source = "/Users/peter/.openclaw/workspace/reports/screenshot.png";
  ensureSandboxWorkspaceForSession.mockResolvedValue({
    ...sandboxWorkspace,
    workspaceAccess: "rw",
  });
  const workspaceDir = "/Users/peter/.openclaw/workspace";
  const result = await normalizeMedia([source], { workspaceDir });
  const stagedPath = path.join("/tmp/outbound-media", path.basename(source));
  expectMedia(result, stagedPath, [stagedPath]);
  expectOutboundAttachmentCall(0, path.resolve(workspaceDir, source));
});

it("stages a file again only after the agent rewrites it", async () => {
  await withTempDir("reply-media-rewrite-", async (workspaceDir) => {
    const file = path.join(workspaceDir, "report.txt");
    await fs.writeFile(file, "draft");
    const normalize = createTestReplyMediaNormalizer({ workspaceDir });
    await normalize({ mediaUrls: ["./report.txt"] });
    await normalize({ mediaUrls: ["./report.txt"] });
    expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(1);
    await fs.writeFile(file, "final");
    await fs.utimes(file, new Date(), new Date(Date.now() + 60_000));
    await normalize({ mediaUrls: ["./report.txt"] });
    expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(2);
  });
});

it("reuses the staged copy after the source file is deleted", async () => {
  await withTempDir("reply-media-deleted-", async (workspaceDir) => {
    const file = path.join(workspaceDir, "report.txt");
    await fs.writeFile(file, "draft");
    const normalize = createTestReplyMediaNormalizer({ workspaceDir });
    const first = await normalize({ mediaUrls: ["./report.txt"] });
    await fs.rm(file);
    const second = await normalize({ mediaUrls: ["./report.txt"] });
    expect(second.mediaUrls).toEqual(first.mediaUrls);
    expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(1);
  });
});

it("shares one staged copy between replies prepared at the same time", async () => {
  await withTempDir("reply-media-parallel-", async (workspaceDir) => {
    await fs.writeFile(path.join(workspaceDir, "report.txt"), "draft");
    const normalize = createTestReplyMediaNormalizer({ workspaceDir });
    await Promise.all([1, 2, 3].map(() => normalize({ mediaUrls: ["./report.txt"] })));
    expect(resolveOutboundAttachmentFromUrl).toHaveBeenCalledTimes(1);
  });
});

it("keeps managed media and source spelling", async () => {
  const source = "/Users/peter/.openclaw/media/tool-image-generation/./generated.png";
  const normalized = "/Users/peter/.openclaw/media/tool-image-generation/generated.png";
  setTestEnvValue("OPENCLAW_STATE_DIR", "/Users/peter/.openclaw");
  const result = await normalizeMedia([source]);
  expectMedia(result, normalized);
  expect(
    collectReplyMediaEntries(result, result.mediaUrls).map((entry) => entry.sourceUrls),
  ).toEqual([[source]]);
  expect(resolveOutboundAttachmentFromUrl).not.toHaveBeenCalled();
});

it("drops managed outbound media symlinks escaping the shared media root without sandbox mapping", async () => {
  if (process.platform === "win32") {
    return;
  }
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-reply-media-state-"));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-reply-media-outside-"));
  const outsideFile = path.join(outsideDir, "secret.png");
  const symlinkPath = path.join(stateDir, "media", "outbound", "linked-secret.png");
  try {
    await fs.mkdir(path.dirname(symlinkPath), { recursive: true });
    await fs.writeFile(outsideFile, "secret", "utf8");
    await fs.symlink(outsideFile, symlinkPath);
    setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
    const result = await normalizeMedia([symlinkPath]);
    expectNoMedia(result);
    expect(resolveOutboundAttachmentFromUrl).not.toHaveBeenCalled();
  } finally {
    await fs.rm(symlinkPath, { force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

it("drops media for host-read media type rejection", async () => {
  const logSpy = vi.spyOn(globals, "logVerbose").mockImplementation(() => {});
  resolveOutboundAttachmentFromUrl.mockRejectedValueOnce(
    new HostReadMediaTypeError("private_media_error"),
  );
  const result = await normalizeMedia(["./private_media_source/settings.toml"]);
  expectNoMedia(result);
  expect(result.text).toBe(
    "⚠️ settings.toml: Rejected by the local attachment allowlist. Send a supported file type.",
  );
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toMatchObject([
    { code: "unsupported-format", label: "settings.toml" },
  ]);
  expect(logSpy).toHaveBeenCalledWith("dropping blocked reply media: reason=unsupported-format");
  expect(JSON.stringify(logSpy.mock.calls)).not.toContain("private_media_");
});

it("keeps surviving media and appends a named receipt for each dropped item", async () => {
  const localSource = "./out/clip.mp4";
  const stagedSource = "/tmp/outbound-media/clip.mp4";
  const remoteSource = "https://example.com/ok.png";
  resolveOutboundAttachmentFromUrl
    .mockRejectedValueOnce(new LocalMediaAccessError("not-found", "missing test fixture"))
    .mockResolvedValueOnce({ path: stagedSource, contentType: "video/mp4" });
  const localAttachment: ReplyMediaAttachment = {
    type: "video",
    path: localSource,
    url: localSource,
    mediaUrl: localSource,
    filePath: localSource,
    name: "Local clip.mp4",
    mimeType: "video/mp4",
    durationMs: 1_500,
    width: 640,
    height: 360,
  };
  const remoteAttachment = { url: remoteSource, name: "Remote chart.png", mimeType: "image/png" };
  const payload: ReplyPayload = {
    text: "Here is the surviving attachment",
    mediaUrls: ["./out/missing.png", remoteSource, localSource],
    attachments: [localAttachment, remoteAttachment],
  };
  const original = structuredClone(payload);

  const result = await createTestReplyMediaNormalizer()(payload);

  expect(result.text).toBe(
    "Here is the surviving attachment\n⚠️ missing.png: File not found. Check the path and try again.",
  );
  expectMedia(result, remoteSource, [remoteSource, stagedSource]);
  expect(result.attachments).toEqual([
    remoteAttachment,
    {
      ...localAttachment,
      path: stagedSource,
      url: stagedSource,
      mediaUrl: stagedSource,
      filePath: stagedSource,
      trustedLocalMedia: true,
    },
  ]);
  expect(payload).toEqual(original);
});

it("threads requester context into shared outbound media access", async () => {
  const requester = {
    cfg: {},
    sessionKey: undefined,
    workspaceDir: "/tmp/agent-workspace",
    messageProvider: "whatsapp",
    accountId: "source-account",
    requesterOrigin: {
      sessionKey: "agent:main:main",
      messageProvider: "whatsapp",
      chatType: "group" as const,
      groupId: "ops",
    },
    requesterSenderId: "sender-1",
    requesterSenderName: "Sender Name",
    requesterSenderUsername: "sender-user",
    requesterSenderE164: "+15551234567",
  };
  const expectedRequest = structuredClone({
    ...requester,
    agentId: undefined,
    mediaSources: [path.join("/tmp/agent-workspace", "out", "photo.png")],
  });
  await createReplyMediaPathNormalizer(requester)({ mediaUrls: ["./out/photo.png"] });
  expect(resolveAgentScopedHostOutboundMediaAccess).toHaveBeenCalledExactlyOnceWith(
    expectedRequest,
  );
});

it("maps a Markdown file link through the sandbox reader without trusting the file URL", async () => {
  ensureSandboxWorkspaceForSession.mockResolvedValue(sandboxWorkspace);
  const result = await createTestReplyMediaNormalizer()(
    parseReplyDirectives("[Download ZIP](file:///workspace/output/final.zip)"),
  );
  expectOutboundAttachmentCall(0, path.join(sandboxWorkspace.workspaceDir, "output/final.zip"));
  expect(result.mediaUrl).toBeDefined();
  expect(result.text).not.toContain("file://");
});

it("does not promote a Markdown file link outside the sandbox into a host read", async () => {
  ensureSandboxWorkspaceForSession.mockResolvedValue(sandboxWorkspace);
  const result = await createTestReplyMediaNormalizer()(
    parseReplyDirectives("[Download ZIP](file:///private/other-session/final.zip)"),
  );
  expectNoMedia(result);
  expect(resolveOutboundAttachmentFromUrl).not.toHaveBeenCalled();
});

it("delivers a sandbox: path link from an auto-parsed reply through the sandbox reader", async () => {
  ensureSandboxWorkspaceForSession.mockResolvedValue(sandboxWorkspace);
  const result = await stageReply({ text: "[orders.csv](sandbox:/workspace/output/orders.csv)" });
  expectOutboundAttachmentCall(0, path.join(sandboxWorkspace.workspaceDir, "output/orders.csv"));
  expect(result.text ?? "").not.toContain("sandbox:");
});
