import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isPathInside } from "../infra/path-guards.js";
import type { PluginDoctorStateMigration } from "./doctor-contract-module.js";

const KEPT_DIRECTORY_NAME = "retired-before-july-2026";

type StateLocation = Pick<
  Parameters<PluginDoctorStateMigration["detectLegacyState"]>[0],
  "config" | "env" | "stateDir" | "serviceWorkspaceDir"
>;
type StateSource = string | { directory: string; prefix?: string; suffix: string };

export type PluginStateRetentionContract = {
  packageName: string;
  stateMigrations: readonly Pick<
    ReturnType<typeof defineRetiredPluginStateMigration>,
    "id" | "assertSupportedState"
  >[];
};

export function defineRetiredPluginStateMigration(params: {
  id: string;
  label: string;
  intermediateVersion: string;
  recoveryInstructions?: string;
  findSources: (input: StateLocation) => readonly StateSource[] | Promise<readonly StateSource[]>;
}): PluginDoctorStateMigration & {
  assertSupportedState(input: StateLocation, sources?: readonly StateSource[]): Promise<void>;
} {
  const inspect = async (input: StateLocation, candidates?: readonly StateSource[]) => {
    const sources: string[] = [];
    for (const source of candidates ?? (await params.findSources(input))) {
      const sourcePath = typeof source === "string" ? source : source.directory;
      try {
        const stat = await fs.lstat(sourcePath);
        if (typeof source === "string" || !stat.isDirectory()) {
          sources.push(sourcePath);
          continue;
        }
        for (const name of await fs.readdir(sourcePath)) {
          if (name.startsWith(source.prefix ?? "") && name.endsWith(source.suffix)) {
            sources.push(path.join(sourcePath, name));
          }
        }
      } catch (error) {
        ignoreMissingPath(error);
      }
    }
    return [...new Set(sources)].toSorted();
  };
  const recovery =
    params.recoveryInstructions ?? "Run openclaw doctor --fix there, then update again.";
  const describe = (sources: readonly string[]) =>
    `${params.label}: these files are from before July 2026 and are no longer used: ${sources.join(", ")}. Nothing was changed.`;
  return {
    id: params.id,
    label: params.label,
    collectBackupResources: async (input) =>
      (await inspect(input)).map((source) => ({ path: source, kind: "file" as const })),
    async detectLegacyState(input) {
      const sources = await inspect(input);
      return sources.length
        ? {
            preview: [
              `${params.label}: move files from before July 2026 that OpenClaw no longer uses to a ${KEPT_DIRECTORY_NAME} folder beside them: ${sources.join(", ")}.`,
            ],
          }
        : null;
    },
    async migrateLegacyState(input) {
      const moved: string[] = [];
      const left: string[] = [];
      const candidates = await params.findSources(input);
      const directories = new Set(
        candidates.flatMap((source) => (typeof source === "string" ? [] : [source.directory])),
      );
      for (const source of await inspect(input, candidates)) {
        try {
          const keptDirectory = path.join(path.dirname(source), KEPT_DIRECTORY_NAME);
          if (
            directories.has(source) ||
            !isPathInside(input.stateDir, source) ||
            !(await fs.lstat(source)).isFile()
          ) {
            left.push(source);
            continue;
          }
          await fs.mkdir(keptDirectory, { recursive: true, mode: 0o700 });
          if (!(await fs.lstat(keptDirectory)).isDirectory()) {
            left.push(source);
            continue;
          }
          const base = path.join(keptDirectory, path.basename(source));
          let kept = base;
          for (let index = 2; await fs.lstat(kept).catch(ignoreMissingPath); index++) {
            kept = `${base}.${index}`;
          }
          await fs.rename(source, kept);
          moved.push(kept);
        } catch (error) {
          left.push(`${source} (${formatErrorMessage(error)})`);
        }
      }
      return {
        changes: moved.length
          ? [
              `${params.label}: moved files from before July 2026 that OpenClaw no longer uses. They are kept at: ${moved.join(", ")}. To import them instead, restore a backup from before the update and install OpenClaw ${params.intermediateVersion}. ${recovery}`,
            ]
          : [],
        warnings: left.length
          ? [
              `${params.label}: didn't move these files from before July 2026 that OpenClaw no longer uses: ${left.join(", ")}. They were left unchanged. To stop this message, move them to another folder.`,
            ]
          : [],
        ...(left.length ? { warningDisposition: "recoverable" as const } : {}),
      };
    },
    async assertSupportedState(input, candidates) {
      const sources = await inspect(input, candidates);
      if (sources.length) {
        throw new Error(
          `${describe(sources)} Move them to another folder, then try again. ` +
            `To import them instead, install OpenClaw ${params.intermediateVersion} first, but only if this install has never run a newer version. ${recovery}`,
        );
      }
    },
  };
}
