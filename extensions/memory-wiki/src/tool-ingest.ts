import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { Type } from "typebox";
import { z } from "../api.js";
import type { ResolvedMemoryWikiConfig } from "./config.js";
import { ingestMemoryWikiSource } from "./ingest.js";

const MAX_BYTES = 512 * 1024;
const safeSegment = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,119}$/u;

// Walk from directory descriptors without following links, even if names are replaced mid-read.
const READ_MARKDOWN = `
import base64, os, stat, sys
workspace, directory, filename, limit = sys.argv[1:]
limit = int(limit)
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open("/", flags)
try:
    for segment in workspace.split("/")[1:] + directory.split("/"):
        child = os.open(segment, flags, dir_fd=fd)
        os.close(fd)
        fd = child
    with os.fdopen(os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as source:
        before = os.fstat(source.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > limit:
            sys.exit(1)
        data = source.read(limit + 1)
        after = os.fstat(source.fileno())
        if len(data) != before.st_size or len(data) > limit or (
            before.st_mtime_ns, before.st_ctime_ns, before.st_size, before.st_nlink
        ) != (after.st_mtime_ns, after.st_ctime_ns, after.st_size, after.st_nlink):
            sys.exit(1)
        sys.stdout.buffer.write(base64.b64encode(data))
finally:
    os.close(fd)
`;

export function createWikiIngestTool(
  config: ResolvedMemoryWikiConfig,
  ctx: OpenClawPluginToolContext<2>,
  generationSignal?: AbortSignal,
) {
  const sandbox = ctx.sandbox;
  const directory = ctx.agentId ? config.ingest.agentMarkdownDirectories[ctx.agentId] : undefined;
  if (
    !sandbox ||
    !ctx.sandboxed ||
    !ctx.sessionKey ||
    !ctx.sessionId ||
    !ctx.agentId ||
    config.vault.scope !== "agent" ||
    config.agentId !== ctx.agentId ||
    typeof directory !== "string" ||
    !directory.split("/").every((part) => safeSegment.test(part)) ||
    !sandbox.workspaceDir.startsWith("/") ||
    !sandbox.workspaceDir
      .slice(1)
      .split("/")
      .every((part) => part && part !== "." && part !== "..")
  ) {
    return null;
  }
  return {
    name: "wiki_ingest",
    label: "Wiki Ingest",
    description:
      "Register one selected Markdown file by basename from the configured sandbox directory in this agent's wiki. Returns a sourceId for wiki_apply, not file contents or a synthesis. After an uncertain result, check wiki_search before retrying.",
    parameters: Type.Object({ filename: Type.String() }, { additionalProperties: false }),
    async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
      const { filename } = z.strictObject({ filename: z.string() }).parse(params);
      if (!safeSegment.test(filename) || !filename.endsWith(".md") || filename.length <= 3) {
        throw new Error("Choose a Markdown basename ending in .md, not a path.");
      }
      const combined =
        signal && generationSignal
          ? AbortSignal.any([signal, generationSignal])
          : (signal ?? generationSignal);
      const assertCurrent = () => {
        combined?.throwIfAborted();
        ctx.assertInvocationCurrent();
        ctx.assertMemoryAudienceCurrent?.();
      };
      assertCurrent();
      const maxOutputBytes = Math.ceil(MAX_BYTES / 3) * 4;
      const result = await sandbox.run({
        argv: [
          "python3",
          "-I",
          "-c",
          READ_MARKDOWN,
          sandbox.workspaceDir,
          directory,
          filename,
          String(MAX_BYTES),
        ],
        maxOutputBytes,
        signal: combined,
      });
      assertCurrent();
      const buffer =
        result.stdout.length <= maxOutputBytes ? Buffer.from(result.stdout, "base64") : null;
      if (
        result.code !== 0 ||
        !buffer ||
        buffer.length > MAX_BYTES ||
        buffer.toString("base64") !== result.stdout ||
        buffer.includes(0)
      ) {
        throw new Error(
          "Cannot read a regular Markdown file within the configured sandbox directory (512 KiB maximum; Python 3 required).",
        );
      }
      const receipt = await ingestMemoryWikiSource({
        config,
        snapshot: { relativePath: `${directory}/${filename}`, buffer, assertCurrent },
        signal: combined,
      });
      return jsonResult({ sourceId: receipt.pageId, created: receipt.created });
    },
  };
}
