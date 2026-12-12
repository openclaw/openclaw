import fs from "node:fs";
import path from "node:path";
import { parseFrontmatterBlockResult } from "../../../packages/markdown-core/src/frontmatter.js";
import {
  isRootFileMissingFailure,
  openRootFileSync,
  readFileDescriptorBoundedSync,
} from "../../infra/boundary-file-read.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import type { ParsedSkillFrontmatter } from "../types.js";
import { parseSkillFrontmatter } from "./frontmatter.js";
import type { Skill } from "./skill-contract.js";
import { materializeSkill } from "./skill-materializer.js";

export type LoadedLocalSkill = {
  skill: Skill;
  frontmatter: ParsedSkillFrontmatter;
  content: string;
};

// Reuse parsing and hashing across checked-out copies, after each boundary-safe read.
// Bound retained instruction text to 8 MiB plus parsed facts; large skills bypass reuse.
const MAX_CACHED_SKILL_CONTENT_CHARS = 16 * 1024;
const MAX_CACHED_SKILL_CONTENTS = 256;
const localSkillContentCache = new Map<string, LoadedLocalSkill>();

// Selection needs only the declared name to rule out a deferred file. Keep no instruction bodies here.
const pluginSkillNames = new Map<
  string,
  {
    version: string;
    declaredName: string;
    parsed?: WeakRef<LoadedLocalSkill>;
  }
>();
const INITIAL_HEADER_BYTES = 64;

function fileVersion(stat: fs.Stats): string {
  return `${stat.dev}/${stat.ino}/${stat.size}/${stat.mtimeMs}/${stat.ctimeMs}`;
}

function rememberPluginSkillName(
  filePath: string,
  stat: fs.Stats,
  declaredName: string,
  parsed?: LoadedLocalSkill,
): string {
  // Long names still load normally; the index holds only short name hints and weak references.
  if (declaredName.length > 256) {
    pluginSkillNames.delete(filePath);
    return declaredName;
  }
  const version = fileVersion(stat);
  const previous = pluginSkillNames.get(filePath);
  if (
    previous?.version === version &&
    previous.declaredName === declaredName &&
    (!parsed || previous.parsed?.deref() === parsed)
  ) {
    return previous.declaredName;
  }
  // A small YAML scalar can be a slice of a much larger frontmatter block.
  const name = Buffer.from(declaredName, "utf16le").toString("utf16le");
  pluginSkillNames.set(filePath, {
    version,
    declaredName: name,
    parsed: parsed && new WeakRef(parsed),
  });
  pruneMapToMaxSize(pluginSkillNames, 4096);
  return name;
}

export type LocalSkillLoadDiagnostic = {
  kind: "read" | "invalid";
  path: string;
  message: string;
};

function openSkillFile(filePath: string, rootRealPath: string, rejectHardlinks?: boolean) {
  return openRootFileSync({
    absolutePath: filePath,
    rootPath: rootRealPath,
    rootRealPath,
    boundaryLabel: "skill root",
    // Operator skill roots are commonly symlinked; fs-safe still rejects hops
    // whose canonical target escapes the skill root.
    rejectSymlinks: false,
    rejectHardlinks: rejectHardlinks !== false,
  });
}

type DeferredNameQuery = {
  stat?: fs.Stats;
  accept: (name: string) => boolean;
};

/** Read complete frontmatter lines without reading the instruction body. */
function readDeclaredName(fd: number, size: number): string | undefined {
  let bytes = Buffer.allocUnsafe(Math.min(INITIAL_HEADER_BYTES, size));
  let used = 0;
  while (used < size) {
    const count = fs.readSync(fd, bytes, used, bytes.length - used, used);
    if (!count) {
      return undefined;
    }
    used += count;
    if (used < bytes.length) {
      continue;
    }
    const text = bytes.toString("utf8", 0, used);
    // A partial line ending in "---" must not masquerade as the closing delimiter at EOF.
    const end =
      used === size ? text.length : Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
    if (end > 0) {
      const parsed = parseFrontmatterBlockResult(text.slice(0, end));
      if (!parsed.issues.length) {
        const name = parsed.frontmatter.name?.trim() ?? "";
        return name;
      }
      if (!parsed.issues.some((issue) => issue.code === "UNTERMINATED_FRONTMATTER")) {
        return undefined;
      }
    }
    if (used < size) {
      const next = Buffer.allocUnsafe(Math.min(bytes.length * 2, size));
      bytes.copy(next);
      bytes = next;
    }
  }
  return undefined;
}

function readSkillFileSync(params: {
  rootRealPath: string;
  filePath: string;
  fallbackName?: string;
  maxBytes?: number;
  pluginSkill?: boolean;
  nameQuery?: DeferredNameQuery;
  rejectHardlinks?: boolean;
  onDiagnostic?: (diagnostic: LocalSkillLoadDiagnostic) => void;
}): { raw: string; stat: fs.Stats; path: string } | null {
  const query = params.nameQuery;
  const fallbackName =
    params.fallbackName ?? (query ? path.basename(path.dirname(params.filePath)).trim() : "");
  if (query?.stat?.isFile()) {
    const known = pluginSkillNames.get(path.join(params.rootRealPath, "SKILL.md"));
    if (
      known?.version === fileVersion(query.stat) &&
      !query.accept(known.declaredName || fallbackName)
    ) {
      return null;
    }
  }
  const opened = openSkillFile(params.filePath, params.rootRealPath, params.rejectHardlinks);
  if (!opened.ok) {
    if (!isRootFileMissingFailure(opened)) {
      const message =
        opened.error instanceof Error
          ? opened.error.message
          : `failed to open skill file (${opened.reason})`;
      params.onDiagnostic?.({
        kind: opened.reason === "validation" ? "invalid" : "read",
        path: params.filePath,
        message,
      });
    }
    return null;
  }
  try {
    if (
      params.pluginSkill &&
      (params.maxBytes === undefined || opened.stat.size <= params.maxBytes)
    ) {
      const hint = pluginSkillNames.get(opened.path);
      if (hint?.version === fileVersion(opened.stat)) {
        if (query && !query.accept(hint.declaredName || fallbackName)) {
          return null;
        }
        const existing = hint.parsed?.deref();
        if (existing) {
          return { raw: existing.content, stat: opened.stat, path: opened.path };
        }
      } else if (query && opened.stat.size > INITIAL_HEADER_BYTES) {
        const name = readDeclaredName(opened.fd, opened.stat.size);
        if (name !== undefined) {
          const declaredName = rememberPluginSkillName(opened.path, opened.stat, name);
          if (!query.accept(declaredName || fallbackName)) {
            return null;
          }
        }
      }
    }
    const raw =
      params.maxBytes === undefined
        ? fs.readFileSync(opened.fd, "utf8")
        : readFileDescriptorBoundedSync(opened.fd, params.maxBytes).toString("utf8");
    return { raw, stat: opened.stat, path: opened.path };
  } catch (error) {
    const message = error instanceof Error ? error.message : "failed to read skill file";
    params.onDiagnostic?.({
      kind: error instanceof RangeError ? "invalid" : "read",
      path: params.filePath,
      message,
    });
    return null;
  } finally {
    fs.closeSync(opened.fd);
  }
}

export function loadSingleSkillDirectory(params: {
  skillDir: string;
  source: string;
  rootRealPath: string;
  readDir?: string;
  maxBytes?: number;
  rejectHardlinks?: boolean;
  nameQuery?: DeferredNameQuery;
  onDiagnostic?: (diagnostic: LocalSkillLoadDiagnostic) => void;
}): LoadedLocalSkill | null {
  const readFilePath = path.join(params.readDir ?? params.skillDir, "SKILL.md");
  const skillFilePath = path.join(params.skillDir, "SKILL.md");
  const file = readSkillFileSync({
    rootRealPath: params.rootRealPath,
    filePath: readFilePath,
    fallbackName: path.basename(params.skillDir).trim(),
    maxBytes: params.maxBytes,
    pluginSkill: params.source === "openclaw-extra",
    nameQuery: params.nameQuery,
    rejectHardlinks: params.rejectHardlinks,
    onDiagnostic: params.onDiagnostic,
  });
  if (!file) {
    return null;
  }
  const { raw } = file;

  const fallbackName = path.basename(params.skillDir).trim();
  const filePath = path.resolve(skillFilePath);
  const baseDir = path.resolve(params.skillDir);
  let loaded = localSkillContentCache.get(raw);
  // An omitted name is directory-derived, including its fallback display title.
  if (loaded && !loaded.frontmatter.name?.trim() && loaded.skill.name !== fallbackName) {
    loaded = undefined;
  }
  if (!loaded) {
    let frontmatter: ParsedSkillFrontmatter;
    try {
      frontmatter = parseSkillFrontmatter(raw);
    } catch (error) {
      const message = error instanceof Error ? error.message : "failed to parse skill frontmatter";
      params.onDiagnostic?.({ kind: "invalid", path: skillFilePath, message });
      return null;
    }
    const name = frontmatter.name?.trim() || fallbackName;
    const description = frontmatter.description?.trim();
    if (!name || !description) {
      params.onDiagnostic?.({
        kind: "invalid",
        path: skillFilePath,
        message: !name ? "name is required" : "description is required",
      });
      return null;
    }
    loaded = {
      skill: materializeSkill({
        content: raw,
        frontmatter,
        name,
        description,
        filePath,
        baseDir,
        source: params.source,
        sourceOptions: { source: params.source, scope: "project", origin: "top-level" },
      }),
      frontmatter,
      content: raw,
    };
  }
  if (raw.length <= MAX_CACHED_SKILL_CONTENT_CHARS) {
    localSkillContentCache.delete(raw);
    localSkillContentCache.set(raw, loaded);
    pruneMapToMaxSize(localSkillContentCache, MAX_CACHED_SKILL_CONTENTS);
  }
  if (params.source === "openclaw-extra") {
    rememberPluginSkillName(
      file.path,
      file.stat,
      loaded.frontmatter.name?.trim() ?? "",
      raw.length <= MAX_CACHED_SKILL_CONTENT_CHARS ? loaded : undefined,
    );
  }

  return {
    skill: {
      ...loaded.skill,
      filePath,
      baseDir,
      source: params.source,
      sourceInfo: { ...loaded.skill.sourceInfo, path: filePath, baseDir, source: params.source },
    },
    frontmatter: { ...loaded.frontmatter },
    content: raw,
  };
}
