import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readRegularFile, readRegularFileSync } from "@openclaw/fs-safe/advanced";
import { parse as parseDotEnv } from "dotenv";
import { stateDirectoryEnvironmentKeys } from "../config/state-dir.js";
import { resolveConfigDir } from "./config-dir.js";
import { resolveGatewayDotEnvPath } from "./dotenv-global-paths.js";
import { decodeDotEnvText } from "./dotenv-text.js";
import { clearFsSafeEnvFallback, normalizeFsSafeNativeEnv } from "./fs-safe-env.js";
import { resolveRequiredHomeDir } from "./home-dir.js";
import { normalizeEnvVarKey } from "./host-env-security.js";

const MAX_DOTENV_FILE_BYTES = 1024 * 1024;
const reportedUtf16Keys = new Set<string>();

type DotEnvWarning = (message: string, meta?: Record<string, unknown>) => void;

type DotEnvEntry = {
  key: string;
  value: string;
};

type LoadedDotEnvFile = {
  filePath: string;
  entries: DotEnvEntry[];
  utf16Entries: DotEnvEntry[];
};

export type GlobalRuntimeDotEnvOptions = {
  env?: NodeJS.ProcessEnv;
  additionalEnvPaths?: string[];
  entryFilter?: (key: string, value: string) => boolean;
  overrideKeys?: Iterable<string>;
  stateEnvPath?: string;
  onWarning?: DotEnvWarning;
};

type ReadDotEnvFileOptions = {
  entryFilter?: (key: string, value: string) => boolean;
  filePath: string;
};

function toDotEnvEntries(params: ReadDotEnvFileOptions, vars: [string, string][]) {
  const entries: DotEnvEntry[] = [];
  for (const [rawKey, value] of vars) {
    const key = normalizeEnvVarKey(rawKey, { portable: true });
    if (key && (params.entryFilter?.(key, value) ?? true)) {
      entries.push({ key, value });
    }
  }
  return entries;
}

function parseDotEnvFile(params: ReadDotEnvFileOptions, content: Buffer): LoadedDotEnvFile {
  const parsed = parseDotEnv(content);
  const decoded = Object.entries(parseDotEnv(decodeDotEnvText(content)));
  const utf16Vars = decoded.filter(([key, value]) => parsed[key] !== value);
  return {
    filePath: params.filePath,
    entries: toDotEnvEntries(params, Object.entries(parsed)),
    utf16Entries: toDotEnvEntries(params, utf16Vars),
  };
}

export function readDotEnvFileCore(params: ReadDotEnvFileOptions): LoadedDotEnvFile | null {
  let content: Buffer;
  try {
    const resolved = fs.realpathSync(params.filePath);
    const { buffer } = readRegularFileSync({
      filePath: resolved,
      maxBytes: MAX_DOTENV_FILE_BYTES,
    });
    content = buffer;
  } catch {
    return null;
  }

  return parseDotEnvFile(params, content);
}

export async function readDotEnvFileAsyncCore(
  params: ReadDotEnvFileOptions,
): Promise<LoadedDotEnvFile | null> {
  let content: Buffer;
  try {
    const resolved = await fs.promises.realpath(params.filePath);
    const { buffer } = await readRegularFile({
      filePath: resolved,
      maxBytes: MAX_DOTENV_FILE_BYTES,
    });
    content = buffer;
  } catch {
    return null;
  }
  return parseDotEnvFile(params, content);
}

function isOpenClawSetting(key: string): boolean {
  return (
    key.startsWith("OPENCLAW_") ||
    key === "PI_CODING_AGENT_DIR" ||
    stateDirectoryEnvironmentKeys.some((name) => name === key)
  );
}

export function loadParsedDotEnvFiles(
  files: LoadedDotEnvFile[],
  env: NodeJS.ProcessEnv,
  overrideKeys?: Iterable<string>,
  onWarning?: DotEnvWarning,
): Map<string, string[]> {
  clearFsSafeEnvFallback(env);
  const preExistingKeys = new Set(Object.keys(env));
  const canonicalizeKey = (key: string): string | null =>
    normalizeEnvVarKey(key, { portable: true })?.toUpperCase() ?? null;
  const normalizedOverrideKeys = new Set(
    [...(overrideKeys ?? [])].flatMap((key) => {
      const normalized = canonicalizeKey(key);
      return normalized ? [normalized] : [];
    }),
  );
  const conflicts = new Map<string, { keptPath: string; ignoredPath: string; keys: Set<string> }>();
  const firstSeen = new Map<string, { value: string; filePath: string }>();
  const appliedKeysByFile = new Map<string, string[]>();

  for (const file of files) {
    for (const { key, value } of file.entries) {
      const canonicalKey = canonicalizeKey(key);
      const mayOverride = canonicalKey !== null && normalizedOverrideKeys.has(canonicalKey);
      const precedenceKey = mayOverride && canonicalKey ? canonicalKey : key;
      if (preExistingKeys.has(key) && !mayOverride) {
        continue;
      }
      const previous = firstSeen.get(precedenceKey);
      if (previous) {
        if (previous.value !== value) {
          const conflictKey = `${previous.filePath}\u0000${file.filePath}`;
          const existing = conflicts.get(conflictKey);
          if (existing) {
            existing.keys.add(key);
          } else {
            conflicts.set(conflictKey, {
              keptPath: previous.filePath,
              ignoredPath: file.filePath,
              keys: new Set([key]),
            });
          }
        }
        continue;
      }
      firstSeen.set(precedenceKey, { value, filePath: file.filePath });
      if (env[key] === undefined || mayOverride) {
        if (mayOverride) {
          for (const inheritedKey of preExistingKeys) {
            if (canonicalizeKey(inheritedKey) === canonicalKey) {
              env[inheritedKey] = value;
            }
          }
        }
        env[key] = value;
        const appliedKeys = appliedKeysByFile.get(file.filePath);
        if (appliedKeys) {
          appliedKeys.push(key);
        } else {
          appliedKeysByFile.set(file.filePath, [key]);
        }
      }
    }
  }

  for (const { filePath, utf16Entries } of files) {
    for (const { key, value } of utf16Entries) {
      const name = key.toUpperCase();
      const isInherited = preExistingKeys.has(key) && !normalizedOverrideKeys.has(name);
      if (env[key] === value || isInherited) {
        continue;
      }
      if (env[key] === undefined && !isOpenClawSetting(name)) {
        env[key] = value;
        appliedKeysByFile.set(filePath, [...(appliedKeysByFile.get(filePath) ?? []), key]);
        continue;
      }
      const warning = `Ignoring ${key} in the UTF-16 text of ${filePath}. Save the file as UTF-8 to use it.`;
      if (!reportedUtf16Keys.has(warning)) {
        reportedUtf16Keys.add(warning);
        onWarning?.(warning);
      }
    }
  }

  normalizeFsSafeNativeEnv(env);
  for (const conflict of conflicts.values()) {
    const keys = [...conflict.keys].toSorted();
    onWarning?.(
      `Conflicting values in ${conflict.keptPath} and ${conflict.ignoredPath} for ${keys.join(", ")}; keeping ${conflict.keptPath}.`,
      { keptPath: conflict.keptPath, ignoredPath: conflict.ignoredPath, keys },
    );
  }
  return appliedKeysByFile;
}

function resolveGlobalDotEnvFiles(opts: GlobalRuntimeDotEnvOptions, env: NodeJS.ProcessEnv) {
  const stateEnvPath = opts.stateEnvPath ?? path.join(resolveConfigDir(env), ".env");
  const globalEnvPaths = [...new Set([stateEnvPath, ...(opts.additionalEnvPaths ?? [])])];
  const gatewayEnvPath = resolveGatewayDotEnvPath(
    stateEnvPath,
    resolveRequiredHomeDir(env, os.homedir),
  );
  const readOptions = {
    entryFilter: opts.entryFilter,
  };
  return {
    globalFiles: globalEnvPaths.map((filePath) => Object.assign({}, readOptions, { filePath })),
    gatewayFile: gatewayEnvPath ? { ...readOptions, filePath: gatewayEnvPath } : undefined,
  };
}

function applyGlobalDotEnvFiles(
  globalEnvs: (LoadedDotEnvFile | null)[],
  gatewayEnv: LoadedDotEnvFile | null,
  env: NodeJS.ProcessEnv,
  overrideKeys?: Iterable<string>,
  onWarning?: DotEnvWarning,
) {
  const parsed = [...globalEnvs, gatewayEnv].filter(
    (file): file is LoadedDotEnvFile => file !== null,
  );
  const appliedKeysByFile = loadParsedDotEnvFiles(parsed, env, overrideKeys, onWarning);
  return {
    dotenvPresentKeys: [
      ...new Set(
        parsed.flatMap((file) => [...file.entries, ...file.utf16Entries].map(({ key }) => key)),
      ),
    ],
    stateEnvAppliedKeys: globalEnvs.flatMap((file) =>
      file ? (appliedKeysByFile.get(file.filePath) ?? []) : [],
    ),
    gatewayEnvAppliedKeys: gatewayEnv ? (appliedKeysByFile.get(gatewayEnv.filePath) ?? []) : [],
  };
}

export function loadGlobalRuntimeDotEnvFilesCore(opts: GlobalRuntimeDotEnvOptions = {}) {
  const env = opts.env ?? process.env;
  const { globalFiles, gatewayFile } = resolveGlobalDotEnvFiles(opts, env);
  const globalEnvs = globalFiles.map(readDotEnvFileCore);
  const gatewayEnv = gatewayFile ? readDotEnvFileCore(gatewayFile) : null;
  return applyGlobalDotEnvFiles(globalEnvs, gatewayEnv, env, opts.overrideKeys, opts.onWarning);
}

export async function loadGlobalRuntimeDotEnvFilesAsyncCore(
  opts: GlobalRuntimeDotEnvOptions & { env: NodeJS.ProcessEnv },
) {
  const { env } = opts;
  const { globalFiles, gatewayFile } = resolveGlobalDotEnvFiles(opts, env);
  const globalEnvs: (LoadedDotEnvFile | null)[] = [];
  for (const file of globalFiles) {
    globalEnvs.push(await readDotEnvFileAsyncCore(file));
  }
  const gatewayEnv = gatewayFile ? await readDotEnvFileAsyncCore(gatewayFile) : null;
  return applyGlobalDotEnvFiles(globalEnvs, gatewayEnv, env, opts.overrideKeys, opts.onWarning);
}
