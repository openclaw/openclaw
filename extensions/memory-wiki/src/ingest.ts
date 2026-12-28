import { isUtf8 } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathExists, readRegularFile } from "openclaw/plugin-sdk/security-runtime";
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
    const { buffer } = await readRegularFile({ filePath: await fs.realpath(filePath) });
    return buffer;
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

type WrittenMemoryWikiSource = {
  sourcePath: string;
  pageId: string;
  pagePath: string;
  title: string;
  bytes: number;
  created: boolean;
};

/** How long a batch writes under one vault lease before it lets other writers in. */
const BATCH_LEASE_MS = 30_000;
/** Gap between two leases. A waiting writer retries every 500 ms, so it has to be longer. */
const BATCH_YIELD_MS = 750;

async function writeMemoryWikiSourcePage(params: {
  config: ResolvedMemoryWikiConfig;
  inputPath: string;
  title?: string;
  nowMs?: number;
  signal?: AbortSignal;
}): Promise<WrittenMemoryWikiSource> {
  await initializeMemoryWikiVault(params.config, {
    ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  params.signal?.throwIfAborted();
  const sourcePath = path.resolve(params.inputPath);
  const buffer = await readIngestFile(sourcePath);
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
  const pagePath = path.join(params.config.vault.path, pageRelativePath);
  const created = !(await pathExists(pagePath));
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

  const existing = created
    ? ""
    : await readExistingWikiPage(
        async () => decodeWikiPageUtf8(await readIngestFile(pagePath), pagePath),
        (error) => asNullableRecord(error)?.code === "ENOENT",
      );
  params.signal?.throwIfAborted();
  await fs.writeFile(
    pagePath,
    existing ? preserveHumanNotesBlock(markdown, existing) : markdown,
    "utf8",
  );
  params.signal?.throwIfAborted();
  await appendMemoryWikiLog(params.config.vault.path, {
    type: "ingest",
    timestamp,
    details: {
      inputPath: sourcePath,
      pageId,
      pagePath: pageRelativePath.split(path.sep).join("/"),
      bytes: buffer.byteLength,
      created,
    },
  });
  return {
    sourcePath,
    pageId,
    pagePath: pageRelativePath.split(path.sep).join("/"),
    title,
    bytes: buffer.byteLength,
    created,
  };
}

export async function ingestMemoryWikiSource(params: {
  config: ResolvedMemoryWikiConfig;
  inputPath: string;
  title?: string;
  nowMs?: number;
  signal?: AbortSignal;
}) {
  return await withMemoryWikiVaultMutation(params.config.vault.path, async () => {
    const written = await writeMemoryWikiSourcePage(params);
    params.signal?.throwIfAborted();
    const compile = await compileMemoryWikiVault(
      params.config,
      params.signal ? { signal: params.signal } : undefined,
    );
    return { ...written, indexUpdatedFiles: compile.updatedFiles };
  });
}

export type IngestMemoryWikiSourceItem = {
  inputPath: string;
  title?: string;
};

export type IngestMemoryWikiSourcesResult = {
  /** Sources written, in list order: always the first `results.length` items. */
  results: WrittenMemoryWikiSource[];
  indexUpdatedFiles: string[];
  /** The item the batch stopped at. It and the items after it were not ingested. */
  failed?: { inputPath: string; error: unknown };
  /** Set when written pages are not in the indexes: the compile failed or never ran. */
  staleIndexError?: unknown;
};

/**
 * Ingest several files with one vault compile. A compile takes longer the larger
 * the vault is, so a batch of N sources pays it once instead of N times.
 *
 * The vault mutation lease is released and taken again after `leaseMs` of writing,
 * because other writers give up after waiting a few minutes for it. The batch stops
 * at the first file that fails; pages written before it are still compiled.
 */
export async function ingestMemoryWikiSources(params: {
  config: ResolvedMemoryWikiConfig;
  items: IngestMemoryWikiSourceItem[];
  nowMs?: number;
  signal?: AbortSignal;
  leaseMs?: number;
  yieldMs?: number;
}): Promise<IngestMemoryWikiSourcesResult> {
  const { config, items, nowMs, signal } = params;
  const leaseMs = params.leaseMs ?? BATCH_LEASE_MS;
  const yieldMs = params.yieldMs ?? BATCH_YIELD_MS;
  const results: WrittenMemoryWikiSource[] = [];

  // Runs under the lease. Returns nothing when the lease is used up and items remain.
  const writeUnderLease = async (): Promise<IngestMemoryWikiSourcesResult | undefined> => {
    const leasedAt = Date.now();
    let failed: IngestMemoryWikiSourcesResult["failed"];
    for (const item of items.slice(results.length)) {
      try {
        results.push(
          await writeMemoryWikiSourcePage({
            config,
            inputPath: item.inputPath,
            ...(item.title !== undefined ? { title: item.title } : {}),
            ...(nowMs !== undefined ? { nowMs } : {}),
            ...(signal ? { signal } : {}),
          }),
        );
      } catch (error) {
        signal?.throwIfAborted();
        failed = { inputPath: item.inputPath, error };
        break;
      }
      if (results.length < items.length && Date.now() - leasedAt >= leaseMs) {
        return undefined;
      }
    }
    const stopped = failed ? { failed } : {};
    if (results.length === 0) {
      return { results, indexUpdatedFiles: [], ...stopped };
    }
    try {
      const compile = await compileMemoryWikiVault(config, signal ? { signal } : undefined);
      return { results, indexUpdatedFiles: compile.updatedFiles, ...stopped };
    } catch (staleIndexError) {
      signal?.throwIfAborted();
      return { results, indexUpdatedFiles: [], ...stopped, staleIndexError };
    }
  };

  for (;;) {
    try {
      const done = await withMemoryWikiVaultMutation(config.vault.path, writeUnderLease);
      if (done) {
        return done;
      }
    } catch (error) {
      signal?.throwIfAborted();
      // The lease could not be taken again. Report what was already written.
      const next = items[results.length];
      if (results.length === 0 || !next) {
        throw error;
      }
      return {
        results,
        indexUpdatedFiles: [],
        failed: { inputPath: next.inputPath, error },
        staleIndexError: error,
      };
    }
    await sleep(yieldMs, undefined, signal ? { signal } : {});
  }
}

/**
 * Parse a `wiki ingest --batch` list: one `<path>[<TAB><title>]` per line;
 * blank lines and `#` comments are skipped.
 */
export function parseMemoryWikiIngestBatch(text: string): IngestMemoryWikiSourceItem[] {
  const items: IngestMemoryWikiSourceItem[] = [];
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith("#")) {
      continue;
    }
    const [inputPath, ...titleParts] = rawLine.split("\t");
    const title = titleParts.join("\t").trim();
    if (!inputPath?.trim()) {
      throw new Error(`Batch line ${index + 1} has no path.`);
    }
    items.push({ inputPath: inputPath.trim(), ...(title ? { title } : {}) });
  }
  return items;
}
