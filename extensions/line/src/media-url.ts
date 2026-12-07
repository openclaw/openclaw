export const LINE_HOSTED_MEDIA_PATH = "/line/media/";

export function isHttpsUrl(value: unknown): boolean {
  return typeof value === "string" && URL.parse(value)?.protocol === "https:";
}
