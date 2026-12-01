import fs from "node:fs/promises";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import type { BufferedCommandResult } from "../process/exec.js";

function assertNoGitFilterAttributes(contents: Buffer): void {
  for (const line of contents.toString("latin1").split(/\r?\n/u)) {
    const fields = line.trimStart().split(/[\t ]+/u);
    if (!fields[0] || fields[0].startsWith("#")) {
      continue;
    }
    if (fields.slice(1).some((field) => /^(?:-|!)?filter(?:=|$)/u.test(field))) {
      throw new Error("GitHub publication workspace uses an unsupported Git clean filter.");
    }
  }
}

export async function readOptionalAttributeFile(file: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

/**
 * `git rev-parse --git-path <name>` result contract: only a successful probe that printed a path
 * names a file. A failure prints nothing and exits non-zero, and a build that cannot report the
 * path prints nothing while still exiting zero, so both answers are rejections. Resolving an empty
 * answer would return the workspace root, which is never the Git path a caller asked for.
 */
export async function resolveGitPathProbe(
  run: (
    argv: string[],
    options: { cwd: string; env?: NodeJS.ProcessEnv; maxOutputBytes?: number },
  ) => Promise<Pick<BufferedCommandResult, "code" | "stdout">>,
  cwd: string,
  name: string,
): Promise<string> {
  const result = await run(["git", "rev-parse", "--git-path", name], { cwd });
  const reported = result.stdout.toString("utf8").trim();
  if (result.code !== 0 || reported.length === 0) {
    throw new Error(`Git did not report the ${name} path.`);
  }
  return path.resolve(cwd, reported);
}

export async function assertGitHubPublicationIndexHasNoFilters(
  cwd: string,
  indexFile: string,
  runPublicationCommand: (
    argv: string[],
    options: { cwd: string; env?: NodeJS.ProcessEnv; maxOutputBytes?: number },
  ) => Promise<Pick<BufferedCommandResult, "code" | "stdout" | "stderr" | "termination" | "error">>,
  maxOutputBytes: number,
): Promise<void> {
  // This private index just produced the accepted tree, including admission pruning.
  // Select attributes in Git instead of buffering every path in that tree.
  const listing = await runPublicationCommand(
    [
      "git",
      "-c",
      "core.fsmonitor=false",
      "ls-files",
      "--cached",
      "--format=%(objectname)",
      "--",
      ":(top,icase,glob)**/.gitattributes",
    ],
    {
      cwd,
      env: { GIT_INDEX_FILE: indexFile, GIT_LITERAL_PATHSPECS: "0" },
      maxOutputBytes,
    },
  );
  if (listing.code !== 0) {
    throw new Error("GitHub publication workspace attributes could not be verified.");
  }
  const attributeObjects = new Set(
    listing.stdout.toString("utf8").trim().split("\n").filter(Boolean),
  );
  if (attributeObjects.size > 1024) {
    throw new Error("GitHub publication workspace has too many Git attribute files.");
  }
  for (const objectId of attributeObjects) {
    const blob = await runPublicationCommand(["git", "cat-file", "blob", objectId], { cwd });
    if (blob.code !== 0) {
      throw new Error("GitHub publication workspace attributes could not be verified.");
    }
    assertNoGitFilterAttributes(blob.stdout);
  }

  let infoPath: string;
  try {
    infoPath = await resolveGitPathProbe(runPublicationCommand, cwd, "info/attributes");
  } catch {
    throw new Error("GitHub publication workspace attributes could not be verified.");
  }
  const attributeFiles = await Promise.all(
    ["GIT_ATTR_GLOBAL", "GIT_ATTR_SYSTEM"].map(
      async (name) => await runPublicationCommand(["git", "var", name], { cwd }),
    ),
  );
  // Git reports disabled attribute paths as an empty, diagnostic-free exit 1.
  if (
    attributeFiles.some(
      (result) =>
        result.code !== 0 &&
        !(
          result.termination === "exit" &&
          result.code === 1 &&
          result.stdout.length === 0 &&
          result.stderr.length === 0 &&
          !result.error
        ),
    )
  ) {
    throw new Error("GitHub publication workspace attributes could not be verified.");
  }
  const paths = [
    infoPath,
    ...attributeFiles.flatMap((result) =>
      result.stdout.length > 0 ? [result.stdout.toString("utf8").trim()] : [],
    ),
  ];
  for (const file of paths) {
    const contents = await readOptionalAttributeFile(file);
    if (contents) {
      assertNoGitFilterAttributes(contents);
    }
  }
}
