import fs from "node:fs";
import path from "node:path";
import { resolveUserPath } from "../utils.js";
import { t } from "../wizard/i18n/index.js";
import { isMissingPathError } from "./errno.js";
import { extractErrorCode, formatErrorMessageWithCode } from "./errors.js";

function workspacePathError(workspaceDir: string, error: unknown): string {
  switch (extractErrorCode(error)) {
    case "ENOTDIR":
      return t("wizard.setup.workspaceNotDirectory", { path: workspaceDir });
    case "ELOOP":
      return t("wizard.setup.workspaceSymlinkLoop", { path: workspaceDir });
    default:
      return t("wizard.setup.workspacePathError", {
        path: workspaceDir,
        error: formatErrorMessageWithCode(error),
      });
  }
}

export async function validateLocalWorkspaceForCreation(
  workspaceDir: string,
): Promise<string | undefined> {
  try {
    const stats = await fs.promises.stat(workspaceDir);
    return stats.isDirectory()
      ? undefined
      : t("wizard.setup.workspaceNotDirectory", { path: workspaceDir });
  } catch (error) {
    return extractErrorCode(error) === "ENOENT"
      ? undefined
      : workspacePathError(workspaceDir, error);
  }
}

export function inspectWorkspacePath(
  workspaceDir: string,
): { message: string; missingLinkTarget?: boolean } | undefined {
  let candidate = resolveUserPath(workspaceDir);
  while (true) {
    try {
      let stats = fs.lstatSync(candidate);
      if (stats.isSymbolicLink()) {
        try {
          stats = fs.statSync(candidate);
        } catch (error) {
          if (isMissingPathError(error)) {
            return {
              message: t("wizard.setup.workspaceSymlinkNotDirectory", { path: candidate }),
              missingLinkTarget: extractErrorCode(error) === "ENOENT",
            };
          }
          throw error;
        }
      }
      return stats.isDirectory()
        ? undefined
        : { message: t("wizard.setup.workspaceNotDirectory", { path: candidate }) };
    } catch (error) {
      if (!isMissingPathError(error)) {
        return { message: workspacePathError(candidate, error) };
      }
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      return { message: t("wizard.setup.workspaceNotDirectory", { path: candidate }) };
    }
    candidate = parent;
  }
}
