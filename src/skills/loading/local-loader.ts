import fs from "node:fs";
import path from "node:path";
import {
  extractFrontmatterBlock,
  parseFrontmatterBlockResult,
} from "../../../packages/markdown-core/src/frontmatter.js";
import {
  isRootFileMissingFailure,
  openRootFileSync,
  readFileDescriptorBoundedSync,
} from "../../infra/boundary-file-read.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS } from "../lifecycle/clawhub-store.js";
import type { ParsedSkillFrontmatter } from "../types.js";
import { parseSkillFrontmatter } from "./frontmatter.js";
import type { Skill } from "./skill-contract.js";
import { materializeSkill } from "./skill-materializer.js";
import { tryRealpath } from "./symlink-targets.js";

export type LocalSkillLoadDiagnostic = {
  kind: "read" | "invalid";
  path: string;
  message: string;
};

export function isDirectorySkillInstruction(filePath: string): boolean {
  const name = path.win32.basename(filePath).toLowerCase();
  return CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS.some((marker) => marker.toLowerCase() === name);
}

export type LoadedLocalSkill = {
  skill: Skill;
  frontmatter: ParsedSkillFrontmatter;
  content: string;
};

const MAX_CACHED_SKILL_CONTENT_CHARS = 16 * 1024;
const MAX_CACHED_SKILL_CONTENTS = 256;
const localSkillContentCache = new Map<string, LoadedLocalSkill>();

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
  const name = Buffer.from(declaredName, "utf16le").toString("utf16le");
  pluginSkillNames.set(filePath, {
    version,
    declaredName: name,
    parsed: parsed && new WeakRef(parsed),
  });
  pruneMapToMaxSize(pluginSkillNames, 4096);
  return name;
}

function openSkillFile(filePath: string, rootRealPath: string, rejectHardlinks?: boolean) {
  return openRootFileSync({
    absolutePath: filePath,
    rootPath: rootRealPath,
    rootRealPath,
    boundaryLabel: "skill root",
    rejectSymlinks: false,
    rejectHardlinks: rejectHardlinks !== false,
  });
}

type DeferredNameQuery = {
  stat?: fs.Stats;
  accept: (name: string) => boolean;
};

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
    const known = pluginSkillNames.get(
      path.join(params.rootRealPath, path.basename(params.filePath)),
    );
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
  fileName?: string;
  fallbackName?: string;
  source: string;
  rootRealPath: string;
  readDir?: string;
  maxBytes?: number;
  rejectHardlinks?: boolean;
  nameQuery?: DeferredNameQuery;
  onDiagnostic?: (diagnostic: LocalSkillLoadDiagnostic) => void;
}): LoadedLocalSkill | null {
  const skillFilePath = path.join(params.skillDir, params.fileName ?? "SKILL.md");
  if (params.readDir && tryRealpath(params.skillDir) !== params.readDir) {
    params.onDiagnostic?.({
      kind: "invalid",
      path: skillFilePath,
      message: "skill directory changed after discovery",
    });
    return null;
  }
  const readFilePath = path.join(params.readDir ?? params.skillDir, params.fileName ?? "SKILL.md");
  const file = readSkillFileSync({
    rootRealPath: params.rootRealPath,
    filePath: readFilePath,
    fallbackName: params.fallbackName ?? path.basename(params.skillDir).trim(),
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
  const instructionsOnly =
    params.fileName !== undefined && !isDirectorySkillInstruction(params.fileName);

  const fallbackName = params.fallbackName ?? path.basename(params.skillDir).trim();
  const filePath = path.resolve(skillFilePath);
  const baseDir = instructionsOnly ? "" : path.resolve(params.skillDir);
  let loaded = localSkillContentCache.get(raw);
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
    if (instructionsOnly && !extractFrontmatterBlock(raw)) {
      return null;
    }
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
      ...(instructionsOnly ? { readContent: raw } : {}),
      source: params.source,
      sourceInfo: {
        ...loaded.skill.sourceInfo,
        path: filePath,
        baseDir: baseDir || undefined,
        source: params.source,
      },
    },
    frontmatter: { ...loaded.frontmatter },
    content: raw,
  };
}
