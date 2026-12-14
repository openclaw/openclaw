import { isUtf8 } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import { timestampMsToIsoString } from "openclaw/plugin-sdk/number-runtime";
import { canAccess } from "openclaw/plugin-sdk/path-existence-runtime";
import { FsSafeError, root as fsRoot } from "openclaw/plugin-sdk/security-runtime";
import {
  decodeWikiPageUtf8,
  preserveHumanNotesBlock,
  renderMarkdownFence,
  escapeWikiTitle,
  renderWikiMarkdown,
} from "./markdown.js";
import {
  setImportedSourceEntry,
  type MemoryWikiImportedSourceGroup,
  type MemoryWikiImportedSourceState,
} from "./source-sync-state.js";
import {
  readExistingWikiPage,
  readWikiPageStat,
  writeGuardedVaultPage,
} from "./vault-page-write.js";

export function renderImportedSourcePage(params: {
  frontmatter: Record<string, unknown> & { title: string };
  sourceHeading: string;
  sourceDetails: string[];
  content: string;
  language: string;
}): string {
  return renderWikiMarkdown({
    frontmatter: params.frontmatter,
    body: [
      `# ${escapeWikiTitle(params.frontmatter.title)}`,
      "",
      `## ${params.sourceHeading}`,
      ...params.sourceDetails,
      "",
      "## Content",
      renderMarkdownFence(params.content, params.language),
      "",
      "## Notes",
      "<!-- openclaw:human:start -->",
      "<!-- openclaw:human:end -->",
      "",
    ].join("\n"),
  });
}

export async function writeImportedSourcePage(params: {
  vaultRoot: string;
  syncKey: string;
  sourcePath: string;
  sourceUpdatedAtMs: number;
  sourceSize: number;
  readSource?: () => Promise<Buffer>;
  renderFingerprint: string;
  pagePath: string;
  group: MemoryWikiImportedSourceGroup;
  state: MemoryWikiImportedSourceState;
  prepareWrite?: () => Promise<unknown>;
  buildRendered: (raw: string, updatedAt: string) => string;
}): Promise<{ pagePath: string; changed: boolean; created: boolean }> {
  const previous = params.state.entries[params.syncKey];
  if (
    previous?.pagePath === params.pagePath &&
    previous.sourcePath === params.sourcePath &&
    previous.sourceUpdatedAtMs === params.sourceUpdatedAtMs &&
    previous.sourceSize === params.sourceSize &&
    previous.renderFingerprint === params.renderFingerprint &&
    (await canAccess(path.join(params.vaultRoot, params.pagePath)))
  ) {
    return { pagePath: params.pagePath, changed: false, created: false };
  }

  // Source metadata checks stay outside vault activation. This boundary keeps
  // unchanged import polls from validating and rereading every retained page.
  await params.prepareWrite?.();
  const vault = await fsRoot(params.vaultRoot);
  const pageStat = await readWikiPageStat(vault, params.pagePath);
  const created = !pageStat;
  const updatedAt = timestampMsToIsoString(params.sourceUpdatedAtMs) ?? new Date().toISOString();
  const bytes = await (params.readSource?.() ?? fs.readFile(params.sourcePath));
  if (!isUtf8(bytes)) {
    throw new Error(
      `Imported source file must be valid UTF-8: ${params.sourcePath}. Restore the source as valid UTF-8 and retry the sync.`,
    );
  }
  const raw = bytes.toString("utf8");
  const rendered = params.buildRendered(raw, updatedAt);
  const existing = pageStat
    ? await readExistingWikiPage(
        async () => decodeWikiPageUtf8(await vault.readBytes(params.pagePath), params.pagePath),
        (error) =>
          error instanceof FsSafeError && (error.code === "not-file" || error.code === "hardlink"),
      )
    : "";
  const nextRendered = existing ? preserveHumanNotesBlock(rendered, existing) : rendered;
  if (existing !== nextRendered) {
    await writeGuardedVaultPage({
      vault,
      pagePath: params.pagePath,
      content: nextRendered,
      pageStat,
      pageLabel: "imported source page",
    });
  }

  setImportedSourceEntry({
    syncKey: params.syncKey,
    state: params.state,
    entry: {
      group: params.group,
      pagePath: params.pagePath,
      sourcePath: params.sourcePath,
      sourceUpdatedAtMs: params.sourceUpdatedAtMs,
      sourceSize: params.sourceSize,
      renderFingerprint: params.renderFingerprint,
    },
  });
  return { pagePath: params.pagePath, changed: existing !== nextRendered, created };
}
