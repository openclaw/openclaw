import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

export const PROJECT_MOVE_NOTICE_TYPE = "openclaw.project-move";

/** Display-only history fact: the chat continued in a project, with this many copied files. */
export type ProjectMoveNotice = { projectName: string; unsavedFiles?: number };

export function readProjectMoveNotice(message: unknown): ProjectMoveNotice | undefined {
  const record = asOptionalRecord(message);
  const details = asOptionalRecord(record?.details);
  const projectName = details?.projectName;
  const unsavedFiles = details?.unsavedFiles;
  if (
    record?.role !== "custom" ||
    record.customType !== PROJECT_MOVE_NOTICE_TYPE ||
    typeof projectName !== "string" ||
    !projectName ||
    projectName.length > 512
  ) {
    return undefined;
  }
  return Number.isSafeInteger(unsavedFiles) && (unsavedFiles as number) > 0
    ? { projectName, unsavedFiles: unsavedFiles as number }
    : { projectName };
}
