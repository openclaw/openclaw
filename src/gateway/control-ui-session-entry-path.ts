import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import { parseControlUiSessionPath } from "@openclaw/session-url-contract/parse";

const RETURN_PATH_QUERY_VALIDATORS = new Map<string, (value: string) => boolean>([
  ["dashboard", (value) => value === "expanded"],
  ["draft", () => true],
  ["message", (value) => Boolean(value.trim()) && !containsAsciiControlCharacter(value)],
  ["transcript", (value) => Boolean(value.trim()) && !containsAsciiControlCharacter(value)],
  ["openclaw_mount_recovery", (value) => /^[0-9]+$/u.test(value)],
  ["__openclawSessionFacePreference", (value) => value === "1"],
  ["__openclawComposerFocus", (value) => value === "1"],
  [
    "__openclawSessionKey",
    (value) => Boolean(value.trim()) && !containsAsciiControlCharacter(value),
  ],
]);

export function isControlUiSessionReturnPathQueryKey(key: string): boolean {
  return RETURN_PATH_QUERY_VALIDATORS.has(key);
}

export function controlUiSessionEntryPath(basePath: string): string {
  return `${basePath}/__openclaw__/session-entry`;
}

export function parseControlUiSessionReturnPath(value: string, basePath: string) {
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    containsAsciiControlCharacter(value) ||
    /[\\ #]/u.test(value)
  ) {
    return null;
  }
  const url = URL.parse(value, "http://localhost");
  if (
    !url ||
    `${url.pathname}${url.search}` !== value ||
    [...url.searchParams].some(
      ([key, queryValue]) =>
        url.searchParams.getAll(key).length > 1 ||
        !RETURN_PATH_QUERY_VALIDATORS.get(key)?.(queryValue),
    )
  ) {
    return null;
  }
  const target = parseControlUiSessionPath(url.pathname, basePath);
  return target?.namespace === "chat" ? target : null;
}

export function buildControlUiSessionEntryUrl(path: string, basePath: string): string {
  return `${controlUiSessionEntryPath(basePath)}?${new URLSearchParams({ path })}`;
}
