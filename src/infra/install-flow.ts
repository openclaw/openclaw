import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolveUserPath } from "../utils.js";
import {
  type ArchiveExtractLimits,
  type ArchiveLogger,
  type ExtractArchiveOptions,
  extractArchive,
  resolvePackedRootDir,
} from "./archive.js";
import { pathExists } from "./fs-safe.js";
import { resolveInstallWorkTimeoutMs } from "./install-mode-options.js";
import { withInstallActivity, type InstallActivityObserver } from "./install-progress.js";
import { withInstallWorkspace } from "./install-source-utils.js";

export async function resolveExistingInstallPath(inputPath: string): Promise<
  | {
      ok: true;
      resolvedPath: string;
      stat: Stats;
    }
  | {
      ok: false;
      error: string;
    }
> {
  const resolvedPath = resolveUserPath(inputPath);
  if (!(await pathExists(resolvedPath))) {
    return { ok: false, error: `path not found: ${resolvedPath}` };
  }
  const stat = await fs.stat(resolvedPath);
  return { ok: true, resolvedPath, stat };
}

export type ExtractedArchiveVerification<TFailure extends { ok: false; error: string }> = {
  limits: ArchiveExtractLimits;
  entryFilter?: ExtractArchiveOptions["entryFilter"];
  verify: (extractDir: string) => Promise<TFailure | null>;
  onExtractionError: (error: unknown) => TFailure;
};

const MACOS_ARCHIVE_METADATA_DIR = "__MACOSX";

const skipMacOSArchiveMetadata: NonNullable<ExtractArchiveOptions["entryFilter"]> = (entry) =>
  entry.path.split("/", 1)[0] === MACOS_ARCHIVE_METADATA_DIR ? "skip" : "extract";

export async function withExtractedArchiveRoot<
  TResult extends { ok: boolean },
  TFailure extends { ok: false; error: string } = never,
>(params: {
  archivePath: string;
  tempDirPrefix: string;
  timeoutMs: number;
  workTimeoutMs?: number | null;
  logger?: ArchiveLogger & InstallActivityObserver;
  limits?: ArchiveExtractLimits;
  verification?: ExtractedArchiveVerification<TFailure>;
  rootMarkers?: readonly string[];
  resolveRootDir?: (extractDir: string) => Promise<string>;
  onExtracted: (rootDir: string) => Promise<TResult>;
}): Promise<TResult | TFailure | { ok: false; error: string }> {
  return await withInstallWorkspace(params.tempDirPrefix, async (tmpDir) => {
    const extractDir = path.join(tmpDir, "extract");
    await fs.mkdir(extractDir, { recursive: true });

    params.logger?.info?.(terminalText`Extracting ${params.archivePath}…`);
    try {
      await withInstallActivity(params.logger, "extract", () =>
        extractArchive({
          archivePath: params.archivePath,
          destDir: extractDir,
          stripComponents: 0,
          timeoutMs: resolveInstallWorkTimeoutMs(params.workTimeoutMs, params.timeoutMs) ?? 0,
          logger: params.logger,
          limits: params.verification?.limits ?? params.limits,
          ...(params.verification
            ? { entryFilter: params.verification.entryFilter }
            : { entryFilter: skipMacOSArchiveMetadata, onFiltered: "skip-entry" }),
          durable: false,
        }),
      );
    } catch (err) {
      if (params.verification) {
        return params.verification.onExtractionError(err);
      }
      return { ok: false, error: `failed to extract archive: ${String(err)}` };
    }

    const verificationFailure = await params.verification?.verify(extractDir);
    if (verificationFailure) {
      return verificationFailure;
    }

    let rootDir;
    try {
      rootDir = params.resolveRootDir
        ? await params.resolveRootDir(extractDir)
        : await resolvePackedRootDir(extractDir, {
            rootMarkers: params.rootMarkers ? [...params.rootMarkers] : undefined,
          });
    } catch (err) {
      return { ok: false, error: String(err) };
    }
    return await params.onExtracted(rootDir);
  });
}
