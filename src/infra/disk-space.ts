import fs from "node:fs";
import path from "node:path";

const PACKAGE_UPDATE_STAGING_TENTHS = 44;

function finiteNonNegativeNumber(value: unknown): number | null {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) && numberValue >= 0 ? numberValue : null;
}

function findExistingDiskSpacePath(targetPath: string): string | null {
  let current = path.resolve(targetPath);
  while (true) {
    try {
      const stats = fs.statSync(current);
      return stats.isDirectory() ? current : path.dirname(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      current = parent;
    }
  }
}

export function tryReadDiskSpace(targetPath: string): {
  targetPath: string;
  checkedPath: string;
  availableBytes: number;
  totalBytes: number | null;
} | null {
  const checkedPath = findExistingDiskSpacePath(targetPath);
  if (!checkedPath) {
    return null;
  }
  try {
    const stats = fs.statfsSync(checkedPath);
    const blockSize = finiteNonNegativeNumber(stats.bsize);
    const availableBlocks = finiteNonNegativeNumber(stats.bavail);
    if (blockSize === null || availableBlocks === null) {
      return null;
    }
    const totalBlocks = finiteNonNegativeNumber(stats.blocks);
    return {
      targetPath,
      checkedPath,
      availableBytes: blockSize * availableBlocks,
      totalBytes: totalBlocks === null ? null : blockSize * totalBlocks,
    };
  } catch {
    return null;
  }
}

export function formatDiskSpaceBytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  const roundedMib = Math.max(0, Math.round(mib));
  if (roundedMib < 1024) {
    return `${roundedMib} MiB`;
  }
  const gib = mib / 1024;
  return `${gib.toFixed(gib < 10 ? 1 : 0)} GiB`;
}

export function describePackageStagingShortfall(
  targetPath: string,
  unpackedSize: number,
): string | null {
  const required = Math.ceil((unpackedSize * PACKAGE_UPDATE_STAGING_TENTHS) / 10);
  const snapshot = tryReadDiskSpace(targetPath);
  if (!snapshot || snapshot.availableBytes >= required) {
    return null;
  }
  return `Update refused: ${formatDiskSpaceBytes(snapshot.availableBytes)} free on the volume holding ${snapshot.checkedPath}; this package update needs about ${formatDiskSpaceBytes(required)}. Free ${formatDiskSpaceBytes(required - snapshot.availableBytes)} there, then retry openclaw update. No changes were made.`;
}
