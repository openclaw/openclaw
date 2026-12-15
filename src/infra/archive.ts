import {
  extractArchive as extractArchiveWithFsSafe,
  type ExtractArchiveOptions,
} from "@openclaw/fs-safe/archive";

export {
  ARCHIVE_LIMIT_ERROR_CODE,
  ArchiveLimitError,
  ArchiveSecurityError,
  DEFAULT_MAX_ARCHIVE_BYTES_ZIP,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_EXTRACTED_BYTES,
  DEFAULT_MAX_ENTRY_BYTES,
  inspectTarArchive,
  readArchiveEntry,
  resolveArchiveKind,
  resolvePackedRootDir,
  type ArchiveLogger,
  type ArchiveEntryKind,
  type ArchiveExtractLimits,
  type ExtractArchiveOptions,
} from "@openclaw/fs-safe/archive";

export async function extractArchive(params: ExtractArchiveOptions): Promise<void> {
  return await extractArchiveWithFsSafe({
    archivePath: params.archivePath,
    destDir: params.destDir,
    timeoutMs: params.timeoutMs,
    durable: params.durable ?? true,
    kind: params.kind,
    stripComponents: params.stripComponents,
    tarGzip: params.tarGzip,
    limits: params.limits,
    logger: params.logger,
    entryModes: params.entryModes,
    entryUmask: params.entryUmask,
    entryFilter: params.entryFilter,
    onFiltered: params.onFiltered,
  });
}
