import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathExists, readRegularFile, root as fsRoot } from "openclaw/plugin-sdk/security-runtime";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { compileMemoryWikiVault } from "./compile.js";
import type { ResolvedMemoryWikiConfig } from "./config.js";
import { appendMemoryWikiLog } from "./log.js";
import {
  decodeWikiPageUtf8,
  preserveHumanNotesBlock,
  slugifyWikiPageStem,
  slugifyWikiSegment,
} from "./markdown.js";
import { withMemoryWikiVaultMutation } from "./mutation-coordinator.js";
import { renderImportedSourcePage } from "./source-page-shared.js";
import { resolveMemoryWikiTimestamp } from "./time.js";
import { readExistingWikiPage } from "./vault-page-write.js";
import { initializeMemoryWikiVault } from "./vault.js";

async function readIngestFile(filePath: string): Promise<Buffer> {
  try {
    // A special file must not hold the vault mutation queue waiting for a writer.
    const { buffer } = await readRegularFile({ filePath: await fs.realpath(filePath) });
    return buffer;
  } catch (cause) {
    // Keep readExistingWikiPage's recovery when a previously visible page disappears.
    if (asNullableRecord(cause)?.code === "ENOENT") {
      throw cause;
    }
    throw new Error(
      `Cannot read wiki ingest file ${filePath}. Choose a readable regular UTF-8 file and retry.`,
      { cause },
    );
  }
}

export async function ingestMemoryWikiSource(
  params: {
    config: ResolvedMemoryWikiConfig;
    title?: string;
    nowMs?: number;
    signal?: AbortSignal;
  } & (
    | { inputPath: string; snapshot?: never }
    | {
        inputPath?: never;
        snapshot: { relativePath: string; buffer: Buffer; assertCurrent: () => void };
      }
  ),
) {
  // Keep the source read-modify-write and nested compile under one vault mutation lease.
  return await withMemoryWikiVaultMutation(params.config.vault.path, async () => {
    const snapshot = params.snapshot;
    snapshot?.assertCurrent();
    const sourcePath =
      params.inputPath !== undefined
        ? path.resolve(params.inputPath)
        : params.snapshot.relativePath;
    const buffer = snapshot ? snapshot.buffer : undefined;
    if (buffer && !isUtf8(buffer)) {
      throw new Error("Source file must be valid UTF-8.");
    }
    await initializeMemoryWikiVault(params.config, {
      ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    });
    params.signal?.throwIfAborted();
    const bytes = buffer ?? (await readIngestFile(sourcePath));
    params.signal?.throwIfAborted();
    if (bytes.subarray(0, 4096).includes(0)) {
      throw new Error(`Cannot ingest binary file as markdown source: ${sourcePath}`);
    }
    if (!isUtf8(bytes)) {
      throw new Error(
        `Source file must be valid UTF-8: ${sourcePath}. Save the source as valid UTF-8 and retry the ingest.`,
      );
    }
    const title =
      params.title?.trim() ||
      path.basename(sourcePath, path.extname(sourcePath)).replace(/[-_]+/g, " ").trim();
    const identity = snapshot
      ? `sandbox-${createHash("sha256").update(sourcePath).update("\0").update(bytes).digest("hex")}`
      : title;
    const slug = slugifyWikiSegment(identity);
    const pageStem = slugifyWikiPageStem(identity);
    const pageId = `source.${slug}`;
    const pageRelativePath = path.join("sources", `${pageStem}.md`);
    const pagePath = path.join(params.config.vault.path, pageRelativePath);
    const created = !(await pathExists(pagePath));
    if (snapshot && !created) {
      throw new Error("Source already exists. Find it with wiki_search.");
    }
    const timestamp = resolveMemoryWikiTimestamp(params.nowMs);

    const markdown = renderImportedSourcePage({
      frontmatter: {
        pageType: "source",
        id: pageId,
        title,
        sourceType: "local-file",
        sourcePath,
        ingestedAt: timestamp,
        updatedAt: timestamp,
        status: "active",
      },
      sourceHeading: "Source",
      sourceDetails: [
        `- Type: \`local-file\``,
        `- Path: \`${sourcePath}\``,
        `- Bytes: ${bytes.byteLength}`,
        `- Updated: ${timestamp}`,
      ],
      content: bytes.toString("utf8"),
      language: "text",
    });

    const existing = created
      ? ""
      : await readExistingWikiPage(
          async () => decodeWikiPageUtf8(await readIngestFile(pagePath), pagePath),
          (error) => asNullableRecord(error)?.code === "ENOENT",
        );
    params.signal?.throwIfAborted();
    if (snapshot) {
      const vault = await fsRoot(params.config.vault.path);
      await vault.write(pageRelativePath, markdown, {
        overwrite: false,
        assertBeforeMutation: snapshot.assertCurrent,
      });
    } else {
      await fs.writeFile(
        pagePath,
        existing ? preserveHumanNotesBlock(markdown, existing) : markdown,
        "utf8",
      );
    }
    params.signal?.throwIfAborted();
    await appendMemoryWikiLog(params.config.vault.path, {
      type: "ingest",
      timestamp,
      details: {
        inputPath: sourcePath,
        pageId,
        pagePath: pageRelativePath.split(path.sep).join("/"),
        bytes: bytes.byteLength,
        created,
      },
    });
    params.signal?.throwIfAborted();
    const compile = await compileMemoryWikiVault(
      params.config,
      params.signal ? { signal: params.signal } : undefined,
    );

    return {
      sourcePath,
      pageId,
      pagePath: pageRelativePath.split(path.sep).join("/"),
      title,
      bytes: bytes.byteLength,
      created,
      indexUpdatedFiles: compile.updatedFiles,
    };
  });
}
