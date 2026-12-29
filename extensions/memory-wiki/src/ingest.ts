import { isUtf8 } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathExists, readRegularFile } from "openclaw/plugin-sdk/security-runtime";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { countMemoryWikiDirectoryEntries, MEMORY_WIKI_WALK_MAX_ENTRIES } from "./bounded-walk.js";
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

export async function readIngestFile(filePath: string): Promise<Buffer> {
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

export const MEMORY_WIKI_BATCH_LEASE_MS = 30_000;
export const MEMORY_WIKI_BATCH_YIELD_MS = 750;

async function writeMemoryWikiSourcePage(params: {
  config: ResolvedMemoryWikiConfig;
  inputPath: string;
  title?: string;
  nowMs?: number;
  signal?: AbortSignal;
  beforeCreate?: () => void;
}): Promise<{ source: WrittenMemoryWikiSource; logFailure?: { error: unknown } }> {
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
  if (created) {
    params.beforeCreate?.();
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
  const source: WrittenMemoryWikiSource = {
    sourcePath,
    pageId,
    pagePath: pageRelativePath.split(path.sep).join("/"),
    title,
    bytes: buffer.byteLength,
    created,
  };
  try {
    await appendMemoryWikiLog(params.config.vault.path, {
      type: "ingest",
      timestamp,
      details: {
        inputPath: sourcePath,
        pageId,
        pagePath: source.pagePath,
        bytes: buffer.byteLength,
        created,
      },
    });
  } catch (error) {
    params.signal?.throwIfAborted();
    return { source, logFailure: { error } };
  }
  return { source };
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
    const { source, logFailure } = await writeMemoryWikiSourcePage(params);
    if (logFailure) {
      throw logFailure.error;
    }
    params.signal?.throwIfAborted();
    const compile = await compileMemoryWikiVault(
      params.config,
      params.signal ? { signal: params.signal } : undefined,
    );
    return { ...source, indexUpdatedFiles: compile.updatedFiles };
  });
}

export type IngestMemoryWikiSourceItem = {
  inputPath: string;
  title?: string;
};

export type IngestMemoryWikiSourcesResult = {
  results: WrittenMemoryWikiSource[];
  indexUpdatedFiles: string[];
  failed?: { inputPath: string; error: unknown; saved?: boolean };
  staleIndexError?: unknown;
  compileSkipped?: boolean;
  vaultError?: unknown;
  unlockError?: unknown;
};

async function countSourceEntriesWithIndex(vaultPath: string): Promise<number> {
  const entries = await countMemoryWikiDirectoryEntries(vaultPath, "sources");
  const indexed = await pathExists(path.join(vaultPath, "sources", "index.md"));
  return entries + (indexed ? 0 : 1);
}

export async function ingestMemoryWikiSources(params: {
  config: ResolvedMemoryWikiConfig;
  items: IngestMemoryWikiSourceItem[];
  nowMs?: number;
  signal?: AbortSignal;
  leaseMs?: number;
  yieldMs?: number;
  maxSourceEntries?: number;
}): Promise<IngestMemoryWikiSourcesResult> {
  const { config, items, nowMs, signal } = params;
  const leaseMs = params.leaseMs ?? MEMORY_WIKI_BATCH_LEASE_MS;
  const yieldMs = params.yieldMs ?? MEMORY_WIKI_BATCH_YIELD_MS;
  const maxSourceEntries = params.maxSourceEntries ?? MEMORY_WIKI_WALK_MAX_ENTRIES;
  const results: WrittenMemoryWikiSource[] = [];

  const writeItems = async (): Promise<IngestMemoryWikiSourcesResult | undefined> => {
    const leasedAt = Date.now();
    let failed: IngestMemoryWikiSourcesResult["failed"];
    let sourceEntries = await countSourceEntriesWithIndex(config.vault.path);
    await initializeMemoryWikiVault(config, {
      ...(nowMs !== undefined ? { nowMs } : {}),
      ...(signal ? { signal } : {}),
    });
    const assertSourcesFit = (added: number) => {
      if (sourceEntries + added > maxSourceEntries) {
        throw new Error(
          `sources/ is full: \`wiki compile\` reads at most ${maxSourceEntries} entries per folder, including its index. Move entries out of sources/ and retry.`,
        );
      }
    };
    const beforeCreate = () => assertSourcesFit(1);
    for (const item of items.slice(results.length)) {
      try {
        assertSourcesFit(0);
        const { source, logFailure } = await writeMemoryWikiSourcePage({
          config,
          inputPath: item.inputPath,
          ...(item.title !== undefined ? { title: item.title } : {}),
          ...(nowMs !== undefined ? { nowMs } : {}),
          ...(signal ? { signal } : {}),
          beforeCreate,
        });
        results.push(source);
        sourceEntries += source.created ? 1 : 0;
        if (logFailure) {
          failed = { inputPath: item.inputPath, error: logFailure.error, saved: true };
          break;
        }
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

  const lease: { returned: boolean; batch?: IngestMemoryWikiSourcesResult } = { returned: false };
  const writeUnderLease = async () => {
    lease.batch = await writeItems();
    lease.returned = true;
  };

  for (;;) {
    lease.returned = false;
    try {
      await withMemoryWikiVaultMutation(config.vault.path, writeUnderLease);
    } catch (error) {
      signal?.throwIfAborted();
      if (lease.batch) {
        return { ...lease.batch, unlockError: error };
      }
      if (results.length === 0) {
        throw error;
      }
      return {
        results,
        indexUpdatedFiles: [],
        compileSkipped: true,
        ...(lease.returned ? { unlockError: error } : { vaultError: error }),
      };
    }
    if (lease.batch) {
      return lease.batch;
    }
    await sleep(yieldMs, undefined, signal ? { signal } : {});
  }
}

export function parseMemoryWikiIngestBatch(text: string): IngestMemoryWikiSourceItem[] {
  const items: IngestMemoryWikiSourceItem[] = [];
  for (const [index, line] of text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .entries()) {
    if (!line.trim() || line.trimStart().startsWith("#")) {
      continue;
    }
    const [inputPath, ...titleParts] = line.split("\t");
    const title = titleParts.join("\t").trim();
    if (!inputPath?.trim()) {
      throw new Error(`Batch line ${index + 1} has no path.`);
    }
    items.push({ inputPath, ...(title ? { title } : {}) });
  }
  return items;
}
