const TOUCHED_FILE_TOOL_NAMES = ["read", "write", "edit", "apply_patch"] as const;

type TouchedFileToolName = (typeof TOUCHED_FILE_TOOL_NAMES)[number];

const TOUCHED_FILE_TOOL_NAME_SET: ReadonlySet<string> = new Set(TOUCHED_FILE_TOOL_NAMES);

const MAY_CONTAIN_TOUCHED_FILE_TOOL_RE = new RegExp(
  `"(?:(?:\\s|\\\\[trnf])*(?:${TOUCHED_FILE_TOOL_NAMES.join("|")})(?:\\s|\\\\[trnf])*)"|\\\\u`,
  "i",
);

export function isTouchedFileToolName(value: string): value is TouchedFileToolName {
  return TOUCHED_FILE_TOOL_NAME_SET.has(value);
}

export function mayContainTouchedFileTool(rawEventJson: string): boolean {
  return MAY_CONTAIN_TOUCHED_FILE_TOOL_RE.test(rawEventJson);
}
