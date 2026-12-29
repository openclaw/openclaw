import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hasHttpUrlPrefix } from "@openclaw/net-policy/url-protocol";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveUserFilesystemPath } from "../infra/home-dir.js";

export { isImmutableGitCommitRef } from "../infra/git-commit-ref.js";

const GIT_SPEC_PREFIX = "git:";

type ParsedGitPluginSpec = {
  input: string;
  url: string;
  ref?: string;
  label: string;
  normalizedSpec: string;
};

function splitGitSpecRef(input: string): { base: string; ref?: string } {
  const hashIndex = input.lastIndexOf("#");
  if (hashIndex > 0) {
    return {
      base: input.slice(0, hashIndex),
      ref: normalizeOptionalString(input.slice(hashIndex + 1)),
    };
  }

  for (
    let atIndex = input.lastIndexOf("@");
    atIndex > 0;
    atIndex = input.lastIndexOf("@", atIndex - 1)
  ) {
    const base = input.slice(0, atIndex);
    const ref = normalizeOptionalString(input.slice(atIndex + 1));
    if (
      (base.endsWith("/") || base.endsWith(path.sep)) &&
      (isLocalGitPath(base) || /^file:\/\//i.test(base))
    ) {
      continue;
    }
    if (
      process.platform === "win32" &&
      path.isAbsolute(input) &&
      input.endsWith(".git") &&
      !base.endsWith(".git")
    ) {
      continue;
    }
    if (ref && isGitSpecBase(base) && !(process.platform === "win32" && ref.includes("\\"))) {
      return { base, ref };
    }
  }

  return { base: input };
}

export function formatLocalGitSpecForDisplay(spec: string): string | undefined {
  if (!/^git:file:\/\//i.test(spec)) {
    return undefined;
  }
  const { base, ref } = splitGitSpecRef(spec.slice(GIT_SPEC_PREFIX.length));
  const localPath = resolveLocalGitSourcePath(base);
  if (Buffer.isBuffer(localPath)) {
    return undefined;
  }
  return localPath && ref ? `${localPath} (ref: ${ref})` : localPath;
}

export function resolveWindowsGitFilePath(url: string): string {
  const escaped = url.replace(/%(?![a-f0-9]{2})|%(?=00)/gi, "%25");
  const normalized = escaped.replace(/%2f|%5c/gi, "/");
  // Git accepts an empty authority followed by a UNC path, and treats an
  // explicit localhost authority as a UNC share too. Node expects a drive
  // letter for an empty host and drops localhost before checking.
  if (/^file:\/{4}[^/]+\/[^/]+/i.test(normalized)) {
    return decodeURIComponent(normalized.slice("file://".length)).replaceAll("/", "\\");
  }
  if (/^file:\/\/localhost\/[^/]+/i.test(normalized)) {
    return `\\\\${decodeURIComponent(normalized.slice("file://".length)).replaceAll("/", "\\")}`;
  }
  // Git treats a raw hash in a rewritten path as a filename character.
  return fileURLToPath(normalized.replaceAll("#", "%23"), { windows: true });
}

export function resolveLocalGitSourcePath(input: string | Buffer): string | Buffer | undefined {
  const url = input.toString();
  if (/^file:\/\//i.test(url)) {
    try {
      if (path.sep === "\\") {
        return resolveWindowsGitFilePath(url);
      }
      // Git unescapes bytes before discarding the host, leaving %00 and
      // unmatched escapes literal. Latin-1 maps each byte to one code unit.
      const decoded = Buffer.from(input)
        .subarray("file://".length)
        .toString("latin1")
        .replace(/%(?!00)([a-f0-9]{2})/gi, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        );
      const start = decoded.indexOf("/");
      if (start === -1 || decoded.includes("\0")) {
        return undefined;
      }
      const bytes = Buffer.from(decoded.slice(start), "latin1");
      return isUtf8(bytes) ? bytes.toString() : bytes;
    } catch {
      return undefined;
    }
  }
  // A Windows drive prefix (including C:repo.git) is a root even if the path is relative.
  if (/^[^/]*:/.test(url) && !path.parse(url).root) {
    // Native clone tries an existing local checkout before scp-style syntax.
    // Keep the original bytes and let acquisition validate the selected suffix.
    if (
      path.sep !== "/" ||
      !["", ".git", ".bundle"].some((suffix) =>
        fs.existsSync(Buffer.concat([Buffer.from(input), Buffer.from(suffix)])),
      )
    ) {
      return undefined;
    }
  }
  if (path.sep === "/" && Buffer.isBuffer(input) && !isUtf8(input)) {
    return input;
  }
  return path.sep === "/" && url.split("/").includes("..") ? url : path.resolve(url);
}

function isLocalGitPath(value: string): boolean {
  return (
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith("~/") ||
    (process.platform === "win32" &&
      (value.startsWith(".\\") ||
        value.startsWith("..\\") ||
        value.startsWith("~\\") ||
        path.isAbsolute(value)))
  );
}

function isGitSpecBase(value: string): boolean {
  return (
    looksLikeGitHubRepoShorthand(value) ||
    looksLikeGitHubHostPath(value) ||
    looksLikeUrlGitSpecBase(value) ||
    looksLikeScpGitUrl(value) ||
    value.endsWith(".git") ||
    isLocalGitPath(value)
  );
}

function looksLikeGitHubRepoShorthand(value: string): boolean {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(value);
}

function looksLikeGitHubHostPath(value: string): boolean {
  return /^github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/i.test(value);
}

function isGitUrl(value: string): boolean {
  if (value.startsWith("-")) {
    return false;
  }
  return (
    /^(?:ssh|git|file):\/\//i.test(value) || looksLikeScpGitUrl(value) || value.endsWith(".git")
  );
}

function looksLikeScpGitUrl(value: string): boolean {
  return /^[^@\s]+@[^:\s]+:.+/.test(value);
}

function looksLikeUrlGitSpecBase(value: string): boolean {
  try {
    const url = new URL(value);
    if (!["http:", "https:", "ssh:", "git:", "file:"].includes(url.protocol)) {
      return false;
    }
    if (url.protocol === "file:") {
      return url.pathname.length > 1;
    }
    return Boolean(url.hostname) && url.pathname.length > 1;
  } catch {
    return false;
  }
}

function stripGitSuffix(value: string): string {
  return value.replace(/\.git$/i, "");
}

function normalizeGitLabel(value: string): string {
  if (hasHttpUrlPrefix(value) || /^(?:ssh|git|file):\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return stripGitSuffix(`${url.hostname}${url.pathname}`).replace(/^\/+/, "");
    } catch {
      return stripGitSuffix(value);
    }
  }
  return stripGitSuffix(value);
}

export function formatGitPluginSpec(url: string, ref?: string): string {
  const separator = process.platform === "win32" && path.isAbsolute(url) ? "#" : "@";
  return `git:${url}${ref ? `${separator}${ref}` : ""}`;
}

export function parseGitPluginSpec(raw: string): ParsedGitPluginSpec | null {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith(GIT_SPEC_PREFIX)) {
    return null;
  }

  const body = trimmed.slice(GIT_SPEC_PREFIX.length).trim();
  if (!body) {
    return null;
  }

  const split = splitGitSpecRef(body);
  const base = split.base.trim();
  if (!base) {
    return null;
  }

  const localPath = isLocalGitPath(base);
  let normalized: { url: string; label: string };
  if (!localPath && (looksLikeGitHubRepoShorthand(base) || looksLikeGitHubHostPath(base))) {
    const repo = stripGitSuffix(base.replace(/^github\.com\//i, ""));
    normalized = { url: `https://github.com/${repo}.git`, label: repo };
  } else if (hasHttpUrlPrefix(base) || isGitUrl(base) || localPath) {
    const url = localPath ? resolveUserFilesystemPath(base) : base;
    normalized = { url, label: normalizeGitLabel(url) };
  } else {
    return null;
  }
  return {
    input: trimmed,
    ...normalized,
    ref: split.ref,
    normalizedSpec: formatGitPluginSpec(normalized.url, split.ref),
  };
}
