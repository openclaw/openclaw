export const EDITOR_IDS = ["cursor", "vscode", "windsurf", "zed"] as const;
export type EditorId = (typeof EDITOR_IDS)[number];

export const EDITOR_LABELS: Record<EditorId, string> = {
  cursor: "Cursor",
  vscode: "VS Code",
  windsurf: "Windsurf",
  zed: "Zed",
};

export function openEditor(editor: EditorId, absPath: string, line?: number | null) {
  const normalizedPath = absPath.replaceAll("\\", "/");
  const urlPath = normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`;
  const encodedPath = urlPath
    .split("/")
    .map((segment, index) =>
      index === 1 && /^[a-z]:$/i.test(segment) ? segment : encodeURIComponent(segment),
    )
    .join("/");
  return window.open(`${editor}://file${encodedPath}${line ? `:${line}` : ""}`);
}
