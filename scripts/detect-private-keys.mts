#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TOOL_NAME = "detect-private-keys";

const KEY = "PRIVATE KEY";
export const PRIVATE_KEY_MARKERS: readonly string[] = [
  `BEGIN RSA ${KEY}`,
  `BEGIN DSA ${KEY}`,
  `BEGIN EC ${KEY}`,
  `BEGIN OPENSSH ${KEY}`,
  `BEGIN ${KEY}`,
  ["PuTTY-User-Key-File-", "2"].join(""),
  `BEGIN SSH2 ENCRYPTED ${KEY}`,
  `BEGIN PGP ${KEY} BLOCK`,
  `BEGIN ENCRYPTED ${KEY}`,
  ["BEGIN OpenVPN Static key V", "1"].join(""),
];

export const PRIVATE_KEY_SCAN_EXCLUDE = /(^|\/)(apps\/ios\/fastlane\/Fastfile$|.*\.test\.ts$)/;

const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

export function findPrivateKeyMarker(content: Buffer): string | undefined {
  return PRIVATE_KEY_MARKERS.find((marker) => content.includes(marker));
}

export function listTrackedRegularFiles(cwd: string): string[] {
  const result = spawnSync("git", ["ls-files", "-z", "--stage"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`git ls-files exited ${result.status}: ${result.stderr.trim()}`);
  }
  const files: string[] = [];
  for (const entry of result.stdout.split("\0")) {
    if (!entry) {
      continue;
    }
    const tabIndex = entry.indexOf("\t");
    const mode = entry.slice(0, entry.indexOf(" "));
    if (REGULAR_FILE_MODES.has(mode)) {
      files.push(entry.slice(tabIndex + 1));
    }
  }
  return files;
}

export type PrivateKeyFinding = { file: string; marker: string };

export function scanFilesForPrivateKeys(
  files: readonly string[],
  cwd: string,
): PrivateKeyFinding[] {
  const findings: PrivateKeyFinding[] = [];
  for (const file of files) {
    if (PRIVATE_KEY_SCAN_EXCLUDE.test(file)) {
      continue;
    }
    const marker = findPrivateKeyMarker(fs.readFileSync(path.resolve(cwd, file)));
    if (marker) {
      findings.push({ file, marker });
    }
  }
  return findings;
}

function main(argv: readonly string[]): number {
  const cwd = process.cwd();
  const files = argv.length > 0 ? argv : listTrackedRegularFiles(cwd);
  const findings = scanFilesForPrivateKeys(files, cwd);
  if (findings.length === 0) {
    console.log(`[${TOOL_NAME}] scanned ${files.length} files; no private keys found.`);
    return 0;
  }
  for (const finding of findings) {
    console.error(`Private key found: ${finding.file} (${finding.marker})`);
  }
  console.error("Remove or rotate the key material; test fixtures belong in *.test.ts files.");
  return 1;
}

function isDirectRun(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  const normalize = (value: string) =>
    process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(process.argv[1]) === normalize(fileURLToPath(import.meta.url));
}

if (isDirectRun()) {
  let exitCode: number;
  try {
    exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error);
    exitCode = 1;
  }
  if (exitCode !== 0) {
    console.error(`[${TOOL_NAME}] FAILED (exit ${exitCode})`);
  }
  process.exitCode = exitCode;
}
