import path from "node:path";
import { replaceFileAtomic } from "@openclaw/fs-safe/atomic";
import { stateRootDirectoryMode } from "../infra/private-dir-mode.js";
import { persistBoundedClobberedConfigSnapshot } from "./io.clobber-snapshot.js";
import type { ConfigIoContext } from "./io.context.js";
import {
  parseConfigJson5,
  resolveConfigForRead,
  resolveConfigIncludesForRead,
} from "./io.read-helpers.js";
import {
  captureConfigRootWriteTarget,
  createConfigFileWriteGuard,
  resolveConfigWriteDirectory,
} from "./io.write-safety.js";
import { ConfigMutationConflictError } from "./mutation-conflict.js";
import { resolveIsConfigReadOnly } from "./paths.js";
import type { ConfigFileSnapshot } from "./types.js";
import { validateConfigObjectWithPlugins } from "./validation.js";
import { captureConfigWriteLockGuard, withConfigWriteLock } from "./write-lock.js";

function skipJson5Trivia(raw: string, start: number): number | null {
  for (let pos = start; pos < raw.length;) {
    if (/\s/.test(raw.charAt(pos))) {
      pos += 1;
    } else if (raw.startsWith("//", pos)) {
      pos = raw.indexOf("\n", pos + 2) + 1 || raw.length;
    } else if (raw.startsWith("/*", pos)) {
      const end = raw.indexOf("*/", pos + 2);
      if (end === -1) {
        return null;
      }
      pos = end + 2;
    } else {
      return pos;
    }
  }
  return raw.length;
}

export function findJsonRootSuffix(raw: string): { raw: string; parsed: unknown } | null {
  let hasPrefix = false;
  let offset = 0;
  while (offset < raw.length) {
    const blankEnd = raw.indexOf("\n", offset) + 1 || raw.length;
    if (!raw.slice(offset, blankEnd).trim()) {
      offset = blankEnd;
      continue;
    }
    const tokenOffset = skipJson5Trivia(raw, offset);
    if (tokenOffset === null || tokenOffset >= raw.length) {
      return null;
    }
    const ch = raw[tokenOffset];
    if (ch === "{") {
      const parsed = hasPrefix ? parseConfigJson5(raw.slice(offset)) : null;
      return parsed?.ok ? { raw: raw.slice(offset), parsed: parsed.parsed } : null;
    }
    const lineEnd = raw.indexOf("\n", tokenOffset) + 1 || raw.length;
    if (ch === "[") {
      const line = raw.slice(tokenOffset, lineEnd);
      const array = parseConfigJson5(line);
      const isArray = array.ok && Array.isArray(array.parsed);
      const close = line.indexOf("]");
      const leadingArray =
        !isArray && close !== -1 ? parseConfigJson5(line.slice(0, close + 1)) : null;
      const isLeadingArray = Boolean(leadingArray?.ok && Array.isArray(leadingArray.parsed));
      const lineStart = tokenOffset === 0 ? 0 : raw.lastIndexOf("\n", tokenOffset - 1) + 1;
      const isTag =
        !isLeadingArray &&
        !raw.slice(lineStart, tokenOffset).trim() &&
        /^\[(?:(?!\/\/|\/\*)[^"'`{[\],])+\](?:\s|$)/.test(line);
      if (isArray ? !hasPrefix : !isTag) {
        return null;
      }
    }
    hasPrefix = true;
    offset = lineEnd;
  }
  return null;
}

export function inspectConfigJsonRootSuffixWithContext(
  context: ConfigIoContext,
  raw: string,
  assertRecoveryCandidate?: (config: unknown) => void,
) {
  const suffixRecovery = findJsonRootSuffix(raw);
  if (!suffixRecovery) {
    return null;
  }
  assertRecoveryCandidate?.(suffixRecovery.parsed);
  let resolved: unknown;
  try {
    resolved = resolveConfigIncludesForRead(
      suffixRecovery.parsed,
      context.configPath,
      context.deps,
    );
  } catch {
    return null;
  }
  const resolution = resolveConfigForRead(
    resolved,
    context.deps.env,
    context.deps.lowerPrecedenceEnv,
  );
  assertRecoveryCandidate?.(resolution.resolvedConfigRaw);
  return { ...suffixRecovery, resolvedConfigRaw: resolution.resolvedConfigRaw };
}

export async function recoverConfigFromJsonRootSuffixWithContext(
  context: ConfigIoContext,
  snapshot: ConfigFileSnapshot,
  assertRecoveryCandidate?: (config: unknown) => void,
): Promise<boolean> {
  if (resolveIsConfigReadOnly(context.deps.env)) {
    return false;
  }
  if (!snapshot.exists || snapshot.valid || typeof snapshot.raw !== "string") {
    return false;
  }
  const raw = snapshot.raw;
  return withConfigWriteLock(
    context.configPath,
    () => recoverConfigJsonRootSuffixUnderLock(context, snapshot, raw, assertRecoveryCandidate),
    context.deps.env,
  );
}

async function recoverConfigJsonRootSuffixUnderLock(
  context: ConfigIoContext,
  snapshot: ConfigFileSnapshot,
  raw: string,
  assertRecoveryCandidate?: (config: unknown) => void,
): Promise<boolean> {
  const suffixRecovery = inspectConfigJsonRootSuffixWithContext(
    context,
    raw,
    assertRecoveryCandidate,
  );
  if (!suffixRecovery) {
    return false;
  }
  const validated = validateConfigObjectWithPlugins(suffixRecovery.resolvedConfigRaw, {
    ...context.pathResolution,
    pluginValidation: context.options.pluginValidation,
    sourceRaw: suffixRecovery.parsed,
  });
  if (!validated.ok) {
    return false;
  }
  if (snapshot.path !== context.configPath) {
    throw new ConfigMutationConflictError("config path changed since last load", {
      retryable: false,
    });
  }
  const { path: publicationPath, pathProof } = captureConfigRootWriteTarget(
    context.configPath,
    context.deps.fs,
  );
  const writeGuard = createConfigFileWriteGuard(
    publicationPath,
    context.deps.fs,
    captureConfigWriteLockGuard(context.configPath),
    {
      snapshot: { ...snapshot, path: publicationPath },
      includeGraph: { hashes: {}, targets: {} },
      targetPathProof: pathProof,
    },
  );
  writeGuard.assertBeforeMutation();
  const clobberedPath = await persistBoundedClobberedConfigSnapshot({
    deps: context.deps,
    configPath: context.configPath,
    raw,
    observedAt: new Date().toISOString(),
  });
  if (clobberedPath === null) {
    context.deps.logger.warn(
      `Config prefix recovery deferred: ${context.configPath}; original config snapshot could not be saved. Retry recovery.`,
    );
    return false;
  }
  await replaceFileAtomic({
    filePath: publicationPath,
    content: suffixRecovery.raw,
    allowDrvfsRenameRecovery: true,
    dirMode:
      stateRootDirectoryMode(
        path.dirname(publicationPath),
        resolveConfigWriteDirectory(context.configPath, publicationPath, context.deps).path,
      ) ?? 0o700,
    mode: 0o600,
    tempPrefix: path.basename(context.configPath),
    fileSystem: writeGuard.fileSystem,
    assertBeforeMutation: writeGuard.assertBeforeMutation,
    onDestinationState: writeGuard.onDestinationState,
  });
  context.deps.logger.warn(
    `Config auto-stripped non-JSON prefix: ${context.configPath} (original saved as ${clobberedPath})`,
  );
  return true;
}
