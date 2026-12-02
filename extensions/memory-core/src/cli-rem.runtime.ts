import fs from "node:fs/promises";
import path from "node:path";
import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import { readMemorySearchManagerStatus } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  defaultRuntime,
  shortenHomePath,
  theme,
} from "openclaw/plugin-sdk/memory-core-host-runtime-cli";
import { resolveMemoryRemDreamingConfig } from "openclaw/plugin-sdk/memory-core-host-status";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { terminalText } from "openclaw/plugin-sdk/terminal-safe-text";
import { resolveMemoryPluginConfig, withMemoryCommand } from "./cli-runtime-common.js";
import type { MemoryRemBackfillOptions, MemoryRemHarnessOptions } from "./cli.types.js";
import { removeBackfillDiaryEntries, writeBackfillDiaryEntries } from "./dreaming-dreams-file.js";
import { DAILY_MEMORY_FILENAME_RE } from "./dreaming-ingestion-state.js";
import { seedHistoricalDailyMemorySignals } from "./dreaming-phases.js";
import type { MemoryCoreRuntimeHost } from "./memory/runtime-host.js";
import { previewGroundedRemMarkdown } from "./rem-evidence.js";
import { previewRemHarness } from "./rem-harness.js";
import { runSessionBackfill, type MemorySessionBackfillOptions } from "./session-backfill.js";
import {
  recordShortTermRecalls,
  removeGroundedShortTermCandidates,
} from "./short-term-promotion.js";
const { heading, muted, warn } = theme;

export async function runMemorySessionBackfill(
  opts: MemorySessionBackfillOptions,
  hostOptions?: MemoryCoreRuntimeHost,
) {
  await withMemoryCommand({
    commandName: "memory session-backfill",
    options: opts,
    purpose: "status",
    ...hostOptions,
    run: async ({ manager, cfg, agentId }) => {
      const workspaceDir = (await readMemorySearchManagerStatus(manager)).workspaceDir?.trim();
      if (!workspaceDir) {
        throw new Error("Memory session-backfill requires a resolvable workspace directory.");
      }
      if (
        opts.rollback &&
        (opts.apply || opts.rem || opts.from || opts.to || opts.archiveFiles?.length)
      ) {
        throw new Error(
          "Memory session-backfill --rollback cannot be combined with input, range, --rem, or --apply options.",
        );
      }
      const pluginConfig = resolveMemoryPluginConfig(cfg);
      const remConfig = resolveMemoryRemDreamingConfig({
        pluginConfig,
        cfg,
      });
      const result = await runSessionBackfill({
        agentId,
        workspaceDir,
        workspaceFileMode: resolveAgentConfig(cfg, agentId)?.workspaceFileMode,
        pluginConfig,
        from: opts.from,
        to: opts.to,
        limitDays: opts.limitDays,
        rem: opts.rem,
        apply: opts.apply,
        rollback: opts.rollback,
        archiveFiles: opts.archiveFiles,
        timezone: remConfig.timezone,
      });
      printSessionBackfillResult(result, opts);
    },
  });
}

export function printSessionBackfillResult(
  result: import("./session-backfill-contract.js").SessionBackfillResult,
  opts: Pick<MemorySessionBackfillOptions, "json">,
) {
  if (opts.json) {
    defaultRuntime.writeJson(result);
    return;
  }
  if (result.rollback) {
    defaultRuntime.log(
      [
        `${heading("Session Backfill")} ${muted("(rollback)")}`,
        muted(terminalText`workspace=${shortenHomePath(result.workspaceDir)}`),
        muted(`removedDiaryEntries=${result.rollback.removedDiaryEntries}`),
        muted(`removedStagedEntries=${result.rollback.removedStagedEntries}`),
      ].join("\n"),
    );
    return;
  }
  const lines = [
    `${heading("Session Backfill")} ${muted(terminalText`(${result.agentId})`)}`,
    muted(terminalText`workspace=${shortenHomePath(result.workspaceDir)}`),
    muted(
      `batches=${result.batchCount ?? 1} days=${result.days.length} candidates=${result.candidateCount} staged=${result.stagedEntries}`,
    ),
  ];
  for (const batch of result.batches ?? []) {
    lines.push(
      muted(
        `batch=${batch.batch} days=${batch.days} candidates=${batch.candidates} staged=${batch.stagedEntries}`,
      ),
    );
  }
  if (result.legacyProgress?.length) {
    lines.push(
      "Some earlier messages couldn’t be matched to a past import, so they were left out to avoid duplicates.",
    );
  }
  for (const day of result.days) {
    lines.push("", heading(terminalText`${day.day}`), muted(`candidates=${day.candidateCount}`));
    lines.push(...day.topCandidates.map((candidate) => terminalText`- ${candidate}`));
  }
  if (result.days.length === 0) {
    lines.push("", "No new hash-untracked trusted session candidates.");
  }
  if (!result.applied && !result.rem) {
    lines.push("", muted("Dry run; use --apply to stage candidates."));
  }
  defaultRuntime.log(lines.join("\n"));
}

export async function runMemoryRemHarness(
  opts: MemoryRemHarnessOptions,
  hostOptions?: MemoryCoreRuntimeHost,
) {
  await withMemoryCommand({
    commandName: "memory rem-harness",
    options: opts,
    purpose: "status",
    ...hostOptions,
    run: async ({ manager, cfg, agentId }) => {
      const managerWorkspaceDir = (
        await readMemorySearchManagerStatus(manager)
      ).workspaceDir?.trim();
      const pluginConfig = resolveMemoryPluginConfig(cfg);
      const remConfig = resolveMemoryRemDreamingConfig({ pluginConfig, cfg });
      const nowMs = Date.now();
      const previewWorkspace = async (
        workspaceDir: string,
        historical?: HistoricalMemoryWorkspace,
      ) => {
        if (!workspaceDir) {
          throw new Error("Memory rem-harness requires a resolvable workspace directory.");
        }
        const seeded = historical
          ? await seedHistoricalDailyMemorySignals({
              workspaceDir,
              filePaths: historical.workspaceSourceFiles,
              limit: remConfig.limit,
              nowMs,
              timezone: remConfig.timezone,
            })
          : undefined;
        const preview = await previewRemHarness({
          workspaceDir,
          cfg,
          pluginConfig,
          grounded: Boolean(opts.grounded),
          groundedInputPaths: historical?.workspaceSourceFiles ?? [],
          includePromoted: Boolean(opts.includePromoted),
          nowMs,
        });
        return { workspaceDir, sourceFiles: historical?.sourceFiles ?? [], seeded, preview };
      };
      const { workspaceDir, sourceFiles, seeded, preview } = opts.path
        ? await withHistoricalMemoryWorkspace("rem-harness", opts.path, (historical) =>
            previewWorkspace(historical.workspaceDir, historical),
          )
        : await previewWorkspace(managerWorkspaceDir ?? "");
      const importedFileCount = seeded?.importedFileCount ?? 0;
      const importedSignalCount = seeded?.importedSignalCount ?? 0;
      const skippedPaths = seeded?.skippedPaths ?? [];
      const groundedInputPaths = preview.groundedInputPaths;
      const remPreview = preview.rem;
      const groundedPreview = preview.grounded;
      const deepCandidates = preview.deep.candidates;
      if (opts.json) {
        defaultRuntime.writeJson({
          workspaceDir,
          sourcePath: opts.path ? path.resolve(opts.path) : null,
          sourceFiles,
          historicalImport: opts.path
            ? {
                importedFileCount,
                importedSignalCount,
                skippedPaths,
              }
            : null,
          remConfig: preview.remConfig,
          deepConfig: {
            minScore: preview.deepConfig.minScore,
            minRecallCount: preview.deepConfig.minRecallCount,
            minUniqueQueries: preview.deepConfig.minUniqueQueries,
            recencyHalfLifeDays: preview.deepConfig.recencyHalfLifeDays,
            maxAgeDays: preview.deepConfig.maxAgeDays ?? null,
            maxPromotedSnippetTokens: preview.deepConfig.maxPromotedSnippetTokens,
          },
          rem: { skipped: preview.remSkipped, ...remPreview },
          grounded: groundedPreview,
          deep: {
            candidateCount: preview.deep.candidateCount,
            candidates: deepCandidates,
          },
        });
        return;
      }
      const lines = [
        `${heading("REM Harness")} ${muted(terminalText`(${agentId})`)}`,
        muted(terminalText`workspace=${shortenHomePath(workspaceDir)}`),
        ...(opts.path
          ? [
              muted(terminalText`sourcePath=${shortenHomePath(path.resolve(opts.path))}`),
              muted(
                `historicalFiles=${sourceFiles.length} importedFiles=${importedFileCount} importedSignals=${importedSignalCount}`,
              ),
              ...(skippedPaths.length > 0
                ? [
                    warn(
                      terminalText`skipped=${skippedPaths.map((entry) => shortenHomePath(entry)).join(", ")}`,
                    ),
                  ]
                : []),
            ]
          : []),
        ...(opts.grounded
          ? [
              muted(
                terminalText`groundedInputs=${groundedInputPaths.length > 0 ? groundedInputPaths.map((entry) => shortenHomePath(entry)).join(", ") : "none"}`,
              ),
            ]
          : []),
        muted(
          `recentRecallEntries=${preview.recallEntryCount} deepCandidates=${deepCandidates.length}`,
        ),
        "",
        heading("REM Preview"),
        ...remPreview.bodyLines.map((line) => terminalText`${line}`),
        ...(groundedPreview
          ? [
              "",
              heading("Grounded REM"),
              ...groundedPreview.files.flatMap((file) => [
                muted(terminalText`${file.path}`),
                file.renderedMarkdown
                  .split("\n")
                  .map((line) => terminalText`${line}`)
                  .join("\n"),
                "",
              ]),
            ]
          : []),
        "",
        heading("Deep Candidates"),
        ...(deepCandidates.length > 0
          ? deepCandidates
              .slice(0, 10)
              .map(
                (candidate) =>
                  terminalText`${candidate.score.toFixed(3)} ${candidate.snippet} [${shortenHomePath(candidate.path)}:${candidate.startLine}-${candidate.endLine}]`,
              )
          : ["- No deep candidates."]),
      ];
      defaultRuntime.log(lines.join("\n"));
    },
  });
}
export async function runMemoryRemBackfill(
  opts: MemoryRemBackfillOptions,
  hostOptions?: MemoryCoreRuntimeHost,
) {
  await withMemoryCommand({
    commandName: "memory rem-backfill",
    options: opts,
    purpose: "status",
    ...hostOptions,
    run: async ({ manager, cfg, agentId }) => {
      const status = await readMemorySearchManagerStatus(manager);
      const workspaceDir = status.workspaceDir?.trim();
      const pluginConfig = resolveMemoryPluginConfig(cfg);
      const remConfig = resolveMemoryRemDreamingConfig({
        pluginConfig,
        cfg,
      });
      if (!workspaceDir) {
        throw new Error("Memory rem-backfill requires a resolvable workspace directory.");
      }
      if (opts.rollback || opts.rollbackShortTerm) {
        const diaryRollback = opts.rollback
          ? await removeBackfillDiaryEntries({ workspaceDir })
          : null;
        const shortTermRollback = opts.rollbackShortTerm
          ? await removeGroundedShortTermCandidates({ workspaceDir })
          : null;
        if (opts.json) {
          defaultRuntime.writeJson({
            workspaceDir,
            rollback: Boolean(opts.rollback),
            rollbackShortTerm: Boolean(opts.rollbackShortTerm),
            ...(diaryRollback
              ? {
                  dreamsPath: diaryRollback.dreamsPath,
                  removedEntries: diaryRollback.removed,
                }
              : {}),
            ...(shortTermRollback
              ? {
                  shortTermStorePath: shortTermRollback.storePath,
                  removedShortTermEntries: shortTermRollback.removed,
                }
              : {}),
          });
          return;
        }
        defaultRuntime.log(
          [
            `${heading("REM Backfill")} ${muted("(rollback)")}`,
            muted(terminalText`workspace=${shortenHomePath(workspaceDir)}`),
            ...(diaryRollback
              ? [
                  muted(terminalText`dreamsPath=${shortenHomePath(diaryRollback.dreamsPath)}`),
                  muted(`removedEntries=${diaryRollback.removed}`),
                ]
              : []),
            ...(shortTermRollback
              ? [
                  muted(
                    terminalText`shortTermStorePath=${shortenHomePath(shortTermRollback.storePath)}`,
                  ),
                  muted(`removedShortTermEntries=${shortTermRollback.removed}`),
                ]
              : []),
          ].join("\n"),
        );
        return;
      }
      if (!opts.path) {
        throw new Error(
          "Memory rem-backfill requires --path <file-or-dir> unless using --rollback.",
        );
      }
      const result = await withHistoricalMemoryWorkspace(
        "rem-backfill",
        opts.path,
        async ({ workspaceDir: scratchDir, sourceFiles, workspaceSourceFiles }) => {
          const grounded = await previewGroundedRemMarkdown({
            workspaceDir: scratchDir,
            inputPaths: workspaceSourceFiles,
          });
          const sourcePathByScratchRelativePath = new Map(
            workspaceSourceFiles.map(
              (scratchPath, index) =>
                [
                  path.relative(scratchDir, scratchPath).replace(/\\/g, "/"),
                  sourceFiles[index] ?? scratchPath,
                ] as const,
            ),
          );
          const entries = grounded.files
            .map((file) => {
              const isoDay = extractIsoDayFromPath(file.path);
              if (!isoDay) {
                return null;
              }
              return {
                isoDay,
                sourcePath: sourcePathByScratchRelativePath.get(file.path) ?? file.path,
                bodyLines: groundedMarkdownToDiaryLines(file.renderedMarkdown),
              };
            })
            .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
          const written = await writeBackfillDiaryEntries({
            workspaceDir,
            workspaceFileMode: resolveAgentConfig(cfg, agentId)?.workspaceFileMode,
            entries,
            timezone: remConfig.timezone,
          });
          let stagedShortTermEntries = 0;
          let replacedShortTermEntries = 0;
          if (opts.stageShortTerm) {
            const cleared = await removeGroundedShortTermCandidates({ workspaceDir });
            replacedShortTermEntries = cleared.removed;
            const shortTermSeedItems = collectGroundedShortTermSeedItems(grounded.files);
            if (shortTermSeedItems.length > 0) {
              await recordShortTermRecalls({
                workspaceDir,
                query: "__dreaming_grounded_backfill__",
                signalType: "grounded",
                results: shortTermSeedItems,
                dedupeByQueryPerDay: true,
                nowMs: Date.now(),
                timezone: remConfig.timezone,
              });
            }
            stagedShortTermEntries = shortTermSeedItems.length;
          }
          return {
            sourceFiles,
            groundedFiles: grounded.scannedFiles,
            written,
            stagedShortTermEntries,
            replacedShortTermEntries,
          };
        },
      );
      const {
        sourceFiles,
        groundedFiles,
        written,
        stagedShortTermEntries,
        replacedShortTermEntries,
      } = result;
      if (opts.json) {
        defaultRuntime.writeJson({
          workspaceDir,
          sourcePath: path.resolve(opts.path),
          sourceFiles,
          groundedFiles,
          writtenEntries: written.written,
          replacedEntries: written.replaced,
          dreamsPath: written.dreamsPath,
          ...(opts.stageShortTerm
            ? {
                stagedShortTermEntries,
                replacedShortTermEntries,
              }
            : {}),
        });
        return;
      }
      defaultRuntime.log(
        [
          `${heading("REM Backfill")} ${muted(terminalText`(${agentId})`)}`,
          muted(terminalText`workspace=${shortenHomePath(workspaceDir)}`),
          muted(terminalText`sourcePath=${shortenHomePath(path.resolve(opts.path))}`),
          muted(
            `historicalFiles=${sourceFiles.length} writtenEntries=${written.written} replacedEntries=${written.replaced}`,
          ),
          ...(opts.stageShortTerm
            ? [
                muted(
                  `stagedShortTermEntries=${stagedShortTermEntries} replacedShortTermEntries=${replacedShortTermEntries}`,
                ),
              ]
            : []),
          muted(terminalText`dreamsPath=${shortenHomePath(written.dreamsPath)}`),
        ].join("\n"),
      );
    },
  });
}
async function listHistoricalDailyFiles(inputPath: string): Promise<string[]> {
  const resolvedPath = path.resolve(inputPath);
  let stat;
  try {
    stat = await fs.stat(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return [];
    }
    throw err;
  }
  if (stat.isFile()) {
    return DAILY_MEMORY_FILENAME_RE.test(path.basename(resolvedPath)) ? [resolvedPath] : [];
  }
  if (!stat.isDirectory()) {
    return [];
  }
  const entries = await fs.readdir(resolvedPath, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && DAILY_MEMORY_FILENAME_RE.test(entry.name))
    .map((entry) => path.join(resolvedPath, entry.name))
    .toSorted((a, b) => path.basename(a).localeCompare(path.basename(b)));
}
type HistoricalMemoryWorkspace = {
  workspaceDir: string;
  sourceFiles: string[];
  workspaceSourceFiles: string[];
};

async function withHistoricalMemoryWorkspace<T>(
  command: "rem-harness" | "rem-backfill",
  inputPath: string,
  run: (workspace: HistoricalMemoryWorkspace) => Promise<T>,
): Promise<T> {
  const sourceFiles = await listHistoricalDailyFiles(inputPath);
  if (sourceFiles.length === 0) {
    throw new Error(
      `Memory ${command} found no YYYY-MM-DD.md files at ${shortenHomePath(path.resolve(inputPath))}.`,
    );
  }
  const workspaceDir = await fs.mkdtemp(
    path.join(resolvePreferredOpenClawTmpDir(), `openclaw-${command}-`),
  );
  // Own the scratch directory through report preparation. Fallible cleanup must
  // finish before callers publish success, or the root can emit a second result.
  try {
    const memoryDir = path.join(workspaceDir, "memory");
    await fs.mkdir(memoryDir, { recursive: true });
    const workspaceSourceFiles: string[] = [];
    for (const filePath of sourceFiles) {
      const destination = path.join(memoryDir, path.basename(filePath));
      await fs.copyFile(filePath, destination);
      workspaceSourceFiles.push(destination);
    }
    return await run({ workspaceDir, sourceFiles, workspaceSourceFiles });
  } finally {
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
}
function extractIsoDayFromPath(filePath: string): string | null {
  const match = path.basename(filePath).match(DAILY_MEMORY_FILENAME_RE);
  return match?.[1] ?? null;
}
function groundedMarkdownToDiaryLines(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .map((line) => line.replace(/^##\s+/, "").trimEnd())
    .filter((line, index, lines) => !(line.length === 0 && lines[index - 1]?.length === 0));
}
function parseGroundedRef(
  fallbackPath: string,
  ref: string,
): { path: string; startLine: number; endLine: number } | null {
  const match = ref.trim().match(/^(.*?):(\d+)(?:-(\d+))?$/);
  if (!match) {
    return null;
  }
  return {
    path: (match[1] ?? fallbackPath).replaceAll("\\", "/").replace(/^\.\//, ""),
    startLine: Math.max(1, Number(match[2])),
    endLine: Math.max(1, Number(match[3] ?? match[2])),
  };
}
function collectGroundedShortTermSeedItems(
  previews: Awaited<ReturnType<typeof previewGroundedRemMarkdown>>["files"],
): Parameters<typeof recordShortTermRecalls>[0]["results"] {
  const items: Parameters<typeof recordShortTermRecalls>[0]["results"] = [];
  const seen = new Set<string>();
  for (const file of previews) {
    const dayBucket = extractIsoDayFromPath(file.path) ?? undefined;
    for (const [signals, score, query, signalCount] of [
      [file.memoryImplications, 0.92, "__dreaming_grounded_backfill__:lasting-update", 2],
      [
        file.candidates.filter((candidate) => candidate.lean === "likely_durable"),
        0.82,
        "__dreaming_grounded_backfill__:candidate",
        1,
      ],
    ] as const) {
      for (const signal of signals) {
        if (!signal.text.trim()) {
          continue;
        }
        const firstRef = signal.refs.find((ref) => ref.trim().length > 0);
        const parsedRef = firstRef ? parseGroundedRef(file.path, firstRef) : null;
        if (!parsedRef) {
          continue;
        }
        const key = `${parsedRef.path}:${parsedRef.startLine}:${parsedRef.endLine}:${query}:${signal.text.toLowerCase()}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        items.push({
          source: "memory",
          path: parsedRef.path,
          startLine: parsedRef.startLine,
          endLine: parsedRef.endLine,
          snippet: signal.text,
          score,
          query,
          signalCount,
          ...(dayBucket ? { dayBucket } : {}),
        });
      }
    }
  }
  return items;
}
