import fs from "node:fs/promises";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import type { BufferedCommandResult } from "../process/exec.js";
import { GitHubPublicationGitVersionError } from "./github-publication-failure.js";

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

type AttributeProbeResult = Pick<
  BufferedCommandResult,
  "code" | "stdout" | "stderr" | "termination" | "error"
>;

type AttributeProbe = (argv: string[], options: { cwd: string }) => Promise<AttributeProbeResult>;

/** Git reports disabled attribute paths as an empty, diagnostic-free exit 1. */
function isDisabledAttributePath(result: AttributeProbeResult): boolean {
  return (
    result.termination === "exit" &&
    result.code === 1 &&
    result.stdout.length === 0 &&
    result.stderr.length === 0 &&
    !result.error
  );
}

/**
 * GIT_ATTR_GLOBAL and GIT_ATTR_SYSTEM arrived in Git 2.42. Older Git answers an
 * unknown variable with usage text on stderr and exit 129, so those versions read
 * the same two paths from the sources `git var` would have reported.
 */
function isUnsupportedAttributeProbe(result: AttributeProbeResult): boolean {
  return (
    result.termination === "exit" &&
    result.code === 129 &&
    /^usage: git var\b/u.test(result.stderr.toString("utf8")) &&
    !result.error
  );
}

/** Mirrors core.attributesFile, xdg_config_home("attributes"), and ETC_GITATTRIBUTES. */
async function readAttributePathsWithoutProbe(cwd: string, run: AttributeProbe): Promise<string[]> {
  const configured = await run(["git", "config", "--path", "--get", "core.attributesFile"], {
    cwd,
  });
  if (configured.code === 0) {
    return [configured.stdout.toString("utf8").trim()];
  }
  if (configured.code !== 1) {
    throw new GitHubPublicationGitVersionError(
      "GitHub publication could not read this host's Git attribute paths: `git config core.attributesFile` failed.",
    );
  }
  const configHome = process.env.XDG_CONFIG_HOME;
  // Git resolves the global file from HOME only, and reads no file when it is unset.
  const global = configHome
    ? [path.join(configHome, "git", "attributes")]
    : process.env.HOME
      ? [path.join(process.env.HOME, ".config", "git", "attributes")]
      : [];
  const execPath = await run(["git", "--exec-path"], { cwd });
  const installation = execPath.stdout.toString("utf8").trim();
  if (execPath.code !== 0 || !installation) {
    throw new GitHubPublicationGitVersionError(
      "GitHub publication could not read this host's Git installation path: `git --exec-path` failed.",
    );
  }
  const prefix = path.dirname(path.dirname(path.dirname(installation)));
  return [...global, path.join(prefix, "etc", "gitattributes")];
}

async function readGlobalAttributePaths(
  cwd: string,
  probes: readonly AttributeProbeResult[],
  run: AttributeProbe,
): Promise<string[]> {
  if (probes.every(isUnsupportedAttributeProbe)) {
    return await readAttributePathsWithoutProbe(cwd, run);
  }
  const paths: string[] = [];
  for (const result of probes) {
    if (isDisabledAttributePath(result)) {
      continue;
    }
    if (result.code !== 0) {
      throw new Error("GitHub publication workspace attributes could not be verified.");
    }
    if (result.stdout.length > 0) {
      paths.push(result.stdout.toString("utf8").trim());
    }
  }
  return paths;
}

export async function assertGitHubPublicationIndexHasNoFilters(
  cwd: string,
  indexFile: string,
  runPublicationCommand: (
    argv: string[],
    options: { cwd: string; env?: NodeJS.ProcessEnv; maxOutputBytes?: number },
  ) => Promise<AttributeProbeResult>,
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

  const infoPath = await runPublicationCommand(
    ["git", "rev-parse", "--git-path", "info/attributes"],
    {
      cwd,
    },
  );
  if (infoPath.code !== 0) {
    throw new Error("GitHub publication workspace attributes could not be verified.");
  }
  const [globalAttributes, systemAttributes] = await Promise.all([
    runPublicationCommand(["git", "var", "GIT_ATTR_GLOBAL"], { cwd }),
    runPublicationCommand(["git", "var", "GIT_ATTR_SYSTEM"], { cwd }),
  ]);
  const attributePaths = [
    path.resolve(cwd, infoPath.stdout.toString("utf8").trim()),
    ...(await readGlobalAttributePaths(
      cwd,
      [globalAttributes, systemAttributes],
      runPublicationCommand,
    )),
  ];
  for (const file of attributePaths) {
    const contents = await readOptionalAttributeFile(file);
    if (contents) {
      assertNoGitFilterAttributes(contents);
    }
  }
}
