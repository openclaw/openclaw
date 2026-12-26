import { isUtf8 } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import { readRegularFile } from "openclaw/plugin-sdk/security-runtime";
import {
  asNullableRecord,
  normalizeOptionalString,
  readNonEmptyStringPreservingWhitespace,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { compileMemoryWikiVault } from "./compile.js";
import type { ResolvedMemoryWikiConfig } from "./config.js";
import { appendMemoryWikiLog } from "./log.js";
import {
  decodeWikiPageUtf8,
  parseWikiMarkdown,
  preserveHumanNotesBlock,
  slugifyWikiPageStem,
  slugifyWikiSegment,
} from "./markdown.js";
import { withMemoryWikiVaultMutation } from "./mutation-coordinator.js";
import { renderImportedSourcePage } from "./source-page-shared.js";
import { resolveMemoryWikiTimestamp } from "./time.js";
import { readExistingWikiPage } from "./vault-page-write.js";
import { initializeMemoryWikiVault } from "./vault.js";

async function readIngestFile(filePath: string): Promise<{ buffer: Buffer; realPath: string }> {
  try {
    const realPath = await fs.realpath(filePath);
    const { buffer } = await readRegularFile({ filePath: realPath });
    return { buffer, realPath };
  } catch (cause) {
    if (asNullableRecord(cause)?.code === "ENOENT") {
      throw cause;
    }
    throw new Error(
      `Cannot read wiki ingest file ${filePath}. Choose a readable regular UTF-8 file and retry.`,
      { cause },
    );
  }
}

async function readExistingSourcePage(pagePath: string): Promise<string | undefined> {
  let missing = false;
  const content = await readExistingWikiPage(
    async () => {
      missing = false;
      return decodeWikiPageUtf8((await readIngestFile(pagePath)).buffer, pagePath);
    },
    (error) => (missing = asNullableRecord(error)?.code === "ENOENT"),
  );
  return missing ? undefined : content;
}

async function assertCanReplaceExistingSourcePage(params: {
  existing: string;
  pageRelativePath: string;
  sourcePath: string;
  sourceRealPath: string;
}): Promise<void> {
  let existingSourceType: string | undefined;
  let existingSourcePath: string | undefined;
  try {
    const parsed = parseWikiMarkdown(params.existing);
    if (parsed.hasFrontmatter) {
      existingSourceType = normalizeOptionalString(parsed.frontmatter.sourceType);
      existingSourcePath = readNonEmptyStringPreservingWhitespace(parsed.frontmatter.sourcePath);
    }
  } catch {
    // Malformed frontmatter cannot prove ownership of the target source page.
  }
  if (
    existingSourceType !== "local-file" ||
    !existingSourcePath ||
    !path.isAbsolute(existingSourcePath)
  ) {
    throw new Error(
      `Refusing to overwrite existing wiki page ${params.pageRelativePath} because it is not a local-file ingested source page. Pass a distinct --title to ingest ${params.sourcePath} separately.`,
    );
  }
  const resolvedExisting = path.resolve(existingSourcePath);
  if (resolvedExisting === params.sourcePath) {
    return;
  }
  if ((await fs.realpath(resolvedExisting).catch(() => undefined)) === params.sourceRealPath) {
    return;
  }
  throw new Error(
    `Refusing to overwrite existing wiki page ${params.pageRelativePath} (already ingested from ${existingSourcePath}). Pass a distinct --title to ingest ${params.sourcePath} separately.`,
  );
}

export async function ingestMemoryWikiSource(params: {
  config: ResolvedMemoryWikiConfig;
  inputPath: string;
  title?: string;
  nowMs?: number;
  signal?: AbortSignal;
}) {
  return await withMemoryWikiVaultMutation(params.config.vault.path, async () => {
    await initializeMemoryWikiVault(params.config, {
      ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    });
    params.signal?.throwIfAborted();
    const sourcePath = path.resolve(params.inputPath);
    const { buffer, realPath: sourceRealPath } = await readIngestFile(sourcePath);
    params.signal?.throwIfAborted();
    if (buffer.subarray(0, 4096).includes(0)) {
      throw new Error(`Cannot ingest binary file as markdown source: ${sourcePath}`);
    }
    if (!isUtf8(buffer)) {
      throw new Error(
        `Source file must be valid UTF-8: ${sourcePath}. Save the source as valid UTF-8 and retry the ingest.`,
      );
    }
    const title =
      params.title?.trim() ||
      path.basename(sourcePath, path.extname(sourcePath)).replace(/[-_]+/g, " ").trim();
    const slug = slugifyWikiSegment(title);
    const pageStem = slugifyWikiPageStem(title);
    const pageId = `source.${slug}`;
    const pageRelativePath = path.join("sources", `${pageStem}.md`);
    const normalizedPageRelativePath = pageRelativePath.split(path.sep).join("/");
    const pagePath = path.join(params.config.vault.path, pageRelativePath);
    const existing = await readExistingSourcePage(pagePath);
    const created = existing === undefined;
    if (existing !== undefined) {
      await assertCanReplaceExistingSourcePage({
        existing,
        pageRelativePath: normalizedPageRelativePath,
        sourcePath,
        sourceRealPath,
      });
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
        `- Bytes: ${buffer.byteLength}`,
        `- Updated: ${timestamp}`,
      ],
      content: buffer.toString("utf8"),
      language: "text",
    });

    params.signal?.throwIfAborted();
    await fs.writeFile(
      pagePath,
      existing !== undefined ? preserveHumanNotesBlock(markdown, existing) : markdown,
      "utf8",
    );
    params.signal?.throwIfAborted();
    await appendMemoryWikiLog(params.config.vault.path, {
      type: "ingest",
      timestamp,
      details: {
        inputPath: sourcePath,
        pageId,
        pagePath: normalizedPageRelativePath,
        bytes: buffer.byteLength,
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
      pagePath: normalizedPageRelativePath,
      title,
      bytes: buffer.byteLength,
      created,
      indexUpdatedFiles: compile.updatedFiles,
    };
  });
}
