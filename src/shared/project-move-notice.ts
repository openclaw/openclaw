import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

export const PROJECT_MOVE_NOTICE_TYPE = "openclaw.project-move";

/** Display-only history fact: the chat continued in a project, with how many edited files came along. */
export function readProjectMoveNotice(
  message: unknown,
): { projectName: string; unsavedFiles?: number } | undefined {
  const record = asOptionalRecord(message);
  const details = asOptionalRecord(record?.details);
  const projectName = details?.projectName;
  const unsavedFiles = details?.unsavedFiles;
  if (
    record?.role !== "custom" ||
    record.customType !== PROJECT_MOVE_NOTICE_TYPE ||
    typeof projectName !== "string" ||
    !projectName
  ) {
    return undefined;
  }
  return typeof unsavedFiles === "number" && unsavedFiles > 0
    ? { projectName, unsavedFiles }
    : { projectName };
}
