import { MARKDOWN_LINK_START_BOUNDARY_SOURCE } from "./markdown-link-boundary.ts";

const HOST_LOCAL_FILE_HREF_RE =
  /^(?:~\/|\/(?:Users|home|tmp|private\/tmp|var\/folders|private\/var\/folders)\/|\/[A-Za-z]:\/|[A-Za-z]:[\\/])/;
const FILE_SEGMENT_SOURCE = "[\\p{L}\\p{M}\\p{N}_.@#+-]+";
const AUTHORED_FILE_SEGMENT_SOURCE = "[^/\\\\:?\\p{Cc}]+";
const SCANNED_EXTENSION_SOURCE = "[A-Za-z][A-Za-z0-9]{0,7}";
const AUTHORED_EXTENSION_SOURCE = "[A-Za-z0-9]{1,8}";
const FILE_LINE_SUFFIX_SOURCE = ":\\d{1,6}(?:[-:]\\d{1,6})?";
function fileGrammar(extension: string, segment = FILE_SEGMENT_SOURCE) {
  const name = `${segment}\\.${extension}`;
  const prefixed = `(?:~\\/|\\.\\.\\/|\\.\\/|\\/)(?:${segment}\\/)*${name}`;
  const domain =
    "[\\p{L}\\p{M}\\p{N}-]+(?:\\.[\\p{L}\\p{M}\\p{N}-]+)*\\.(?:[\\p{L}\\p{M}]{2,}|[xX][nN]--[A-Za-z0-9-]+)";
  const unprefixed = `(?!${domain}\\/)${segment}(?:\\/${segment})*\\/${name}`;
  const windowsAbsolute = `[A-Za-z]:[\\\\/](?:${segment}[\\\\/])*${name}`;
  const end = "(?!\\.?[\\p{L}\\p{M}\\p{N}_])";
  const multiSegment = `(?:${prefixed}|${windowsAbsolute}|${unprefixed})(?:${FILE_LINE_SUFFIX_SOURCE})?${end}`;
  const bareWithLine = `${name}${FILE_LINE_SUFFIX_SOURCE}${end}`;
  const source = `${multiSegment}|${bareWithLine}`;
  return {
    source,
    exact: new RegExp(`^(?:${multiSegment}|${bareWithLine})$`, "u"),
    bare: new RegExp(`^${segment}\\.(${SCANNED_EXTENSION_SOURCE})$`, "u"),
  };
}
const SCANNED_FILE = fileGrammar(SCANNED_EXTENSION_SOURCE);
const AUTHORED_FILE = fileGrammar(AUTHORED_EXTENSION_SOURCE, AUTHORED_FILE_SEGMENT_SOURCE);
export const MARKDOWN_FILE_LINK_SCAN_RE = new RegExp(
  `${MARKDOWN_LINK_START_BOUNDARY_SOURCE}(?:${SCANNED_FILE.source})`,
  "gu",
);
const FILE_LINE_SUFFIX_RE = /:(\d{1,6})(?:[-:]\d{1,6})?$/;
const AUTOLINK_FILE_EXTENSIONS = new Set([
  "astro",
  "bash",
  "c",
  "cc",
  "cfg",
  "cjs",
  "conf",
  "cpp",
  "cs",
  "css",
  "csv",
  "diff",
  "fish",
  "go",
  "h",
  "hpp",
  "htm",
  "html",
  "ini",
  "java",
  "js",
  "json",
  "jsonc",
  "jsx",
  "kt",
  "kts",
  "less",
  "lock",
  "log",
  "markdown",
  "md",
  "mdx",
  "mjs",
  "patch",
  "plist",
  "proto",
  "py",
  "rb",
  "rs",
  "scss",
  "sh",
  "sql",
  "svelte",
  "svg",
  "swift",
  "toml",
  "ts",
  "tsx",
  "txt",
  "vue",
  "xml",
  "yaml",
  "yml",
  "zsh",
]);

export type MarkdownFileLinkTarget = {
  path: string;
  line?: number | null;
  fragment?: string;
  sessionKey?: string;
  messageEntryId?: string;
  documentRelative?: boolean;
};

export function markdownFileLinkFromEvent(event: Event): MarkdownFileLinkTarget | null {
  const target = event.target;
  if (!(target instanceof Element)) {
    return null;
  }
  const link = target.closest<HTMLAnchorElement>("a[data-file-path]");
  return link && markdownFileLinkFromAnchor(link);
}

export function markdownFileLinkFromAnchor(link: HTMLAnchorElement): MarkdownFileLinkTarget | null {
  const path = link.dataset.filePath;
  const fragment = link.dataset.fileFragment;
  if (path === undefined || (!path && fragment === undefined)) {
    return null;
  }
  const line = link.dataset.fileLine;
  const sessionKey = link.closest<HTMLElement>("[data-file-session-key]")?.dataset.fileSessionKey;
  const messageEntryId =
    link.closest<HTMLElement>("[data-file-entry-id]")?.dataset.fileEntryId ??
    (!sessionKey ? link.closest<HTMLElement>("[data-entry-id]")?.dataset.entryId : undefined);
  return {
    path,
    line: line ? Number.parseInt(line, 10) : null,
    ...(fragment !== undefined ? { fragment } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(messageEntryId ? { messageEntryId } : {}),
    ...(link.dataset.fileDocumentRelative === "true" ? { documentRelative: true } : {}),
  };
}

export function markdownFileLinkFromKeyboardEvent(
  event: KeyboardEvent,
): MarkdownFileLinkTarget | null {
  if (event.key !== "Enter" && event.key !== " ") {
    return null;
  }
  const target = markdownFileLinkFromEvent(event);
  if (target) {
    event.preventDefault();
  }
  return target;
}

export function splitMarkdownFileLineSuffix(raw: string): { path: string; line: number | null } {
  const match = FILE_LINE_SUFFIX_RE.exec(raw);
  const line = match?.[1];
  return match && line
    ? { path: raw.slice(0, match.index), line: Number.parseInt(line, 10) }
    : { path: raw, line: null };
}

function isAllowlistedBareFilename(raw: string, grammar: RegExp): boolean {
  if (raw.includes("/") || raw.includes("\\")) {
    return false;
  }
  const match = grammar.exec(raw);
  return Boolean(match?.[1] && AUTOLINK_FILE_EXTENSIONS.has(match[1].toLowerCase()));
}

export function parseMarkdownFileLinkTarget(
  raw: string,
  options?: { authored?: boolean },
): { path: string; line: number | null } | null {
  const target = raw.trim();
  const grammar = options?.authored ? AUTHORED_FILE : SCANNED_FILE;
  if (!grammar.exact.test(target) && !isAllowlistedBareFilename(target, grammar.bare)) {
    return null;
  }
  const parsed = splitMarkdownFileLineSuffix(target);
  if (
    !options?.authored &&
    parsed.path.includes("/") &&
    !/^(?:~\/|\.{1,2}\/|\/|[A-Za-z]:[\\/])/.test(parsed.path) &&
    !AUTOLINK_FILE_EXTENSIONS.has(parsed.path.slice(parsed.path.lastIndexOf(".") + 1).toLowerCase())
  ) {
    return null;
  }
  return parsed;
}

export function isHostLocalMarkdownFileHref(href: string): boolean {
  return HOST_LOCAL_FILE_HREF_RE.test(href.trim());
}

export function parseMarkdownDocumentFileLinkTarget(
  href: string,
  purpose: "read" | "select" = "read",
) {
  const path = href.split(purpose === "select" ? /[?#]/ : "#", 1)[0] ?? "";
  const hash = purpose === "read" ? href.indexOf("#") : -1;
  if (path.includes("?")) {
    return null;
  }
  let decoded: string;
  let fragment: string | undefined;
  try {
    decoded = decodeURIComponent(path);
    if (hash >= 0) {
      fragment = decodeURIComponent(href.slice(hash + 1));
    }
  } catch {
    return null;
  }
  const target = splitMarkdownFileLineSuffix(decoded);
  if (
    (!target.path && hash !== 0) ||
    /^(?:[/\\]|~[/\\]|[a-z][a-z0-9+.-]*:)/i.test(target.path) ||
    /\p{Cc}/u.test(decoded)
  ) {
    return null;
  }
  return { ...target, fragment };
}
