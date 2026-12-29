import fs from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import type { PluginDoctorStateMigration } from "openclaw/plugin-sdk/runtime-doctor-migrations";

const RETIRED_FILE_NAMES = ["model-picker-preferences.json", "thread-bindings.json"] as const;
const KEPT_DIRECTORY_NAME = "retired-before-july-2026";

type StateLocation = { stateDir: string };

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (error) {
    if (extractErrorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function findRetiredFiles({ stateDir }: StateLocation): Promise<string[]> {
  const found: string[] = [];
  for (const name of RETIRED_FILE_NAMES) {
    const filePath = path.join(stateDir, "discord", name);
    if (await pathExists(filePath)) {
      found.push(filePath);
    }
  }
  return found;
}

async function resolveFreeKeptPath(keptDirectory: string, name: string): Promise<string> {
  let candidate = path.join(keptDirectory, name);
  for (let index = 2; await pathExists(candidate); index++) {
    candidate = path.join(keptDirectory, `${name}.${index}`);
  }
  return candidate;
}

function resolveKeptDirectory({ stateDir }: StateLocation): string {
  return path.join(stateDir, "discord", KEPT_DIRECTORY_NAME);
}

export const discordRetiredStateMigration: PluginDoctorStateMigration = {
  id: "discord-retired-state",
  label: "Discord retired model preferences and thread bindings",
  collectBackupResources: async (input) =>
    (await findRetiredFiles(input)).map((filePath) => ({ path: filePath, kind: "file" as const })),
  async detectLegacyState(input) {
    const files = await findRetiredFiles(input);
    return files.length
      ? {
          preview: [
            `Discord: move files from before July 2026 that OpenClaw no longer reads to ${resolveKeptDirectory(input)}: ${files.join(", ")}.`,
          ],
        }
      : null;
  },
  async migrateLegacyState(input) {
    const files = await findRetiredFiles(input);
    if (!files.length) {
      return { changes: [], warnings: [] };
    }
    const keptDirectory = resolveKeptDirectory(input);
    const moved: string[] = [];
    const left: string[] = [];
    for (const filePath of files) {
      try {
        if (!(await fs.lstat(filePath)).isFile()) {
          left.push(filePath);
          continue;
        }
        await fs.mkdir(keptDirectory, { recursive: true, mode: 0o700 });
        if (!(await fs.lstat(keptDirectory)).isDirectory()) {
          left.push(filePath);
          continue;
        }
        const keptPath = await resolveFreeKeptPath(keptDirectory, path.basename(filePath));
        await fs.rename(filePath, keptPath);
        moved.push(path.basename(keptPath));
      } catch (error) {
        const code = extractErrorCode(error);
        left.push(code ? `${filePath} (${code})` : filePath);
      }
    }
    return {
      changes: moved.length
        ? [
            `Discord: moved files from before July 2026 that OpenClaw no longer reads to ${keptDirectory}: ${moved.join(", ")}. Recent models and thread bindings saved by that version aren't carried over.`,
          ]
        : [],
      warnings: left.length
        ? [
            `Discord: couldn't move files from before July 2026 that OpenClaw no longer reads: ${left.join(", ")}. They were left unchanged. Move them out of the state folder to stop this message.`,
          ]
        : [],
      ...(left.length ? { warningDisposition: "recoverable" as const } : {}),
    };
  },
};
