import fs from "node:fs";
import path from "node:path";
import { resolveUserPath } from "../utils.js";
import { t } from "../wizard/i18n/index.js";
import { isMissingPathError } from "./errno.js";
import { extractErrorCode, formatErrorMessageWithCode } from "./errors.js";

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
        const message =
          extractErrorCode(error) === "ELOOP"
            ? t("wizard.setup.workspaceSymlinkLoop", { path: candidate })
            : t("wizard.setup.workspacePathError", {
                path: candidate,
                error: formatErrorMessageWithCode(error),
              });
        return { message };
      }
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      return { message: t("wizard.setup.workspaceNotDirectory", { path: candidate }) };
    }
    candidate = parent;
  }
}
