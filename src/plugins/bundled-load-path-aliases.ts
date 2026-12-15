import path from "node:path";

type BundledPluginLoadPathAliasKind = "current" | "legacy";

type BundledPluginLoadPathAlias = {
  kind: BundledPluginLoadPathAliasKind;
  path: string;
};

type PackagedBundledPluginPath = {
  packageRoot: string;
  bundledRoot: string;
  bundledLeaf: string;
};

type LegacyBundledPluginPath = {
  packageRoot: string;
  legacyRoot: string;
  bundledLeaf: string;
};

const PACKAGED_BUNDLED_ROOTS = [
  path.join("dist", "extensions"),
  path.join("dist-runtime", "extensions"),
] as const;

export function normalizeBundledLookupPath(targetPath: string): string {
  const normalized = path.normalize(targetPath);
  const root = path.parse(normalized).root;
  let trimmed = normalized;
  while (trimmed.length > root.length && (trimmed.endsWith(path.sep) || trimmed.endsWith("/"))) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

function findBundledRoot(
  localPath: string,
  roots: readonly string[] = PACKAGED_BUNDLED_ROOTS,
): PackagedBundledPluginPath | null {
  const normalized = normalizeBundledLookupPath(localPath);
  for (const packagedRoot of roots) {
    const marker = `${path.sep}${packagedRoot}`;
    const markerIndex = normalized.lastIndexOf(marker);
    if (markerIndex === -1) {
      continue;
    }
    const markerEnd = markerIndex + marker.length;
    if (normalized.length !== markerEnd && normalized[markerEnd] !== path.sep) {
      continue;
    }
    return {
      packageRoot: normalized.slice(0, markerIndex),
      bundledRoot: normalized.slice(0, markerEnd),
      bundledLeaf: normalized.slice(markerEnd + path.sep.length),
    };
  }
  return null;
}

export function parsePackagedBundledPluginPath(
  localPath: string,
): PackagedBundledPluginPath | null {
  const packaged = findBundledRoot(localPath);
  return packaged?.bundledLeaf ? packaged : null;
}

function buildLegacyBundledPath(localPath: string): string | null {
  const packaged = parsePackagedBundledPluginPath(localPath);
  if (!packaged) {
    return null;
  }
  return path.join(packaged.packageRoot, "extensions", packaged.bundledLeaf);
}

export function buildLegacyBundledRootPath(localPath: string): string | null {
  const packaged = findBundledRoot(localPath);
  return packaged ? path.join(packaged.packageRoot, "extensions") : null;
}

export function parseLegacyBundledPluginPath(localPath: string): LegacyBundledPluginPath | null {
  const legacy = findBundledRoot(localPath, ["extensions"]);
  if (!legacy?.bundledLeaf) {
    return null;
  }
  return {
    packageRoot: legacy.packageRoot,
    legacyRoot: legacy.bundledRoot,
    bundledLeaf: legacy.bundledLeaf,
  };
}

export function buildBundledPluginLoadPathAliases(localPath: string): BundledPluginLoadPathAlias[] {
  const legacyPath = buildLegacyBundledPath(localPath);
  if (!legacyPath) {
    return [];
  }
  return [
    { kind: "current", path: localPath },
    { kind: "legacy", path: legacyPath },
  ];
}
