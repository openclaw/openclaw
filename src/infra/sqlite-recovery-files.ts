/** Offline SQLite recovery preserves journals before moving the main pathname. */
import fs from "node:fs";
import { resolveSqliteDatabaseFilePaths } from "./sqlite-files.js";

type SqliteRecoveryMove = {
  destinationPath: string;
  sourcePath: string;
};

export function moveSqliteFilesAside(
  sqlitePath: string,
  assertCurrent: () => void,
): {
  movedFiles: string[];
  skippedFiles: string[];
} {
  const recoveryFiles = inspectSqliteRecoveryFiles(sqlitePath);
  const moves = planSqliteRecoveryMoves(recoveryFiles.existing);
  const completed: typeof moves = [];
  try {
    // Preserve every journal before removing the main pathname. Recovery is
    // offline; rollback restores the set after a caught rename failure.
    for (const move of moves.toSorted((left, right) => {
      if (left.sourcePath === sqlitePath) {
        return 1;
      }
      if (right.sourcePath === sqlitePath) {
        return -1;
      }
      return left.sourcePath.localeCompare(right.sourcePath);
    })) {
      assertCurrent();
      fs.renameSync(move.sourcePath, move.destinationPath);
      completed.push(move);
    }
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    const preservedPaths: string[] = [];
    for (const move of completed.toReversed()) {
      try {
        assertCurrent();
        if (fs.lstatSync(move.sourcePath, { throwIfNoEntry: false })) {
          throw new Error(`rollback source was recreated: ${move.sourcePath}`, {
            cause: error,
          });
        }
        fs.renameSync(move.destinationPath, move.sourcePath);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
        preservedPaths.push(move.destinationPath);
      }
    }
    if (rollbackErrors.length > 0) {
      const rollbackDetails = rollbackErrors
        .map((rollbackError) => String(rollbackError))
        .join("; ");
      throw new Error(
        `Could not move corrupt SQLite file set aside or restore it: ${sqlitePath}; rollback failures: ${rollbackDetails}. Preserved recovery files: ${preservedPaths.join(", ")}`,
        { cause: error },
      );
    }
    throw error;
  }
  return {
    movedFiles: moves.map((move) => move.destinationPath),
    skippedFiles: recoveryFiles.missing,
  };
}

export function restoreSqliteFilesAside(
  sqlitePath: string,
  movedFiles: readonly string[],
  assertCurrent: () => void,
): void {
  const sourcePaths = resolveSqliteDatabaseFilePaths(sqlitePath);
  const moves = movedFiles.map((destinationPath) => {
    const sourcePath = sourcePaths.find((candidate) =>
      destinationPath.startsWith(`${candidate}.corrupt-`),
    );
    if (!sourcePath) {
      throw new Error(`Unknown preserved SQLite recovery path: ${destinationPath}`);
    }
    return { destinationPath, sourcePath };
  });
  const ordered = moves.toSorted((left, right) => {
    if (left.sourcePath === sqlitePath) {
      return -1;
    }
    if (right.sourcePath === sqlitePath) {
      return 1;
    }
    return left.sourcePath.localeCompare(right.sourcePath);
  });
  const restoreErrors: unknown[] = [];
  const preservedPaths: string[] = [];
  for (let index = 0; index < ordered.length; index += 1) {
    const move = ordered[index]!;
    try {
      assertCurrent();
      if (fs.lstatSync(move.sourcePath, { throwIfNoEntry: false })) {
        throw new Error(`restore source was recreated: ${move.sourcePath}`);
      }
      fs.renameSync(move.destinationPath, move.sourcePath);
    } catch (error) {
      restoreErrors.push(error);
      preservedPaths.push(move.destinationPath);
      if (move.sourcePath === sqlitePath) {
        preservedPaths.push(
          ...ordered.slice(index + 1).map((remaining) => remaining.destinationPath),
        );
        break;
      }
    }
  }
  if (restoreErrors.length > 0) {
    const details = restoreErrors.map((error) => String(error)).join("; ");
    throw new Error(
      `Could not restore the preserved SQLite file set to ${sqlitePath}; restore failures: ${details}. Preserved recovery files: ${preservedPaths.join(", ")}`,
    );
  }
}

export function inspectSqliteRecoveryFiles(sqlitePath: string): {
  existing: string[];
  missing: string[];
} {
  const existing: string[] = [];
  const missing: string[] = [];
  for (const candidate of resolveSqliteDatabaseFilePaths(sqlitePath)) {
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat) {
      missing.push(candidate);
    } else if (!stat.isFile()) {
      throw new Error(`SQLite recovery path is not a regular file: ${candidate}`);
    } else {
      existing.push(candidate);
    }
  }
  return { existing, missing };
}

export function planSqliteRecoveryMoves(sourcePaths: readonly string[]): SqliteRecoveryMove[] {
  const timestampSuffix = `.corrupt-${Date.now()}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = attempt === 0 ? timestampSuffix : `${timestampSuffix}.${attempt}`;
    const moves = sourcePaths.map((sourcePath) => ({
      destinationPath: `${sourcePath}${suffix}`,
      sourcePath,
    }));
    if (moves.every((move) => !fs.lstatSync(move.destinationPath, { throwIfNoEntry: false }))) {
      return moves;
    }
  }
  throw new Error(`Could not choose recovery paths for ${sourcePaths[0] ?? "SQLite files"}`);
}
