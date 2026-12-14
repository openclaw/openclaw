import path from "node:path";

export const LINE_HOSTED_MEDIA_PATH = "/line/media/";

export function isHttpsUrl(value: unknown): boolean {
  return typeof value === "string" && URL.parse(value)?.protocol === "https:";
}

export function isLocalLineMediaSource(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (!URL.canParse(value) || value.startsWith("file:") || path.win32.isAbsolute(value))
  );
}
