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

export function findJsonRootSuffix(raw: string): { raw: string; parsed: unknown } | null {
  let hasPrefix = false;
  let offset = 0;
  while (offset < raw.length) {
    const nextNewline = raw.indexOf("\n", offset);
    const lineEnd = nextNewline === -1 ? raw.length : nextNewline + 1;
    let line = raw.slice(offset, lineEnd).trimStart();
    while (line.startsWith("/*")) {
      const end = line.indexOf("*/", 2);
      if (end === -1) {
        return null;
      }
      line = line.slice(end + 2).trimStart();
    }
    if (line.startsWith("[") && !/^\[(?:(?!\/\/|\/\*)[^"'`{[\],])+\](?:\s|$)/.test(line)) {
      const array = parseConfigJson5(line);
      if (!array.ok || !Array.isArray(array.parsed)) {
        return null;
      }
    }
    if (line.startsWith("{")) {
      if (!hasPrefix) {
        return null;
      }
      const candidate = raw.slice(offset);
      const parsed = parseConfigJson5(candidate);
      return parsed.ok ? { raw: candidate, parsed: parsed.parsed } : null;
    }
    if (line && !line.startsWith("//")) {
      hasPrefix = true;
    }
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
