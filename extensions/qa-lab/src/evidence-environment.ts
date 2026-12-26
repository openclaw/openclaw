import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { QaEvidenceIdentity } from "./evidence-summary-schema.js";

const QA_EVIDENCE_GIT_PROBE_TIMEOUT_MS = 5_000;
const execFileAsync = promisify(execFile);

export async function captureQaEvidenceSourceIdentity(
  repoRoot: string,
  params: { gitTimeoutMs?: number; trustedCheckout?: boolean } = {},
) {
  const gitTimeoutMs = params.gitTimeoutMs ?? QA_EVIDENCE_GIT_PROBE_TIMEOUT_MS;
  if (!Number.isSafeInteger(gitTimeoutMs) || gitTimeoutMs <= 0) {
    throw new Error("Source identity Git timeout must be a positive integer.");
  }
  const options = {
    cwd: repoRoot,
    encoding: "utf8" as const,
    timeout: gitTimeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  };
  const runGit = async (args: string[]) => {
    try {
      return await execFileAsync(
        "git",
        params.trustedCheckout === true
          ? ["-c", `safe.directory=${path.resolve(repoRoot)}`, ...args]
          : args,
        options,
      );
    } catch (cause) {
      throw new Error(
        `Source identity git ${args[0]} failed in ${repoRoot} (deadline ${gitTimeoutMs}ms).`,
        { cause },
      );
    }
  };
  const { stdout: ref } = await runGit(["rev-parse", "HEAD"]);
  const [{ stdout: patch }, { stdout: untrackedOutput }] = await Promise.all([
    runGit(["diff", "--binary", "HEAD", "--", "."]),
    runGit(["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  const gitSha = ref.trim();
  const untracked = untrackedOutput.split("\0").filter(Boolean).toSorted();
  if (!patch.length && !untracked.length) {
    return { gitSha, sourceDirty: false, sourcePatchSha256: null };
  }
  const hash = createHash("sha256").update(createHash("sha256").update(patch).digest());
  for (const relativePath of untracked) {
    const filePath = path.join(repoRoot, relativePath);
    const stat = await fs.lstat(filePath);
    const contents = stat.isSymbolicLink()
      ? await fs.readlink(filePath)
      : stat.isFile()
        ? await fs.readFile(filePath)
        : "";
    hash.update(
      JSON.stringify([
        relativePath,
        stat.mode,
        createHash("sha256").update(contents).digest("hex"),
      ]),
    );
  }
  return { gitSha, sourceDirty: true, sourcePatchSha256: hash.digest("hex") };
}

function resolveQaEvidenceCheckoutRef(repoRoot?: string) {
  try {
    const ref = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: repoRoot ?? process.cwd(),
      encoding: "utf8",
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: QA_EVIDENCE_GIT_PROBE_TIMEOUT_MS,
    }).trim();
    return ref || undefined;
  } catch {
    return undefined;
  }
}

export function resolveQaEvidenceEnvironment(params: {
  env?: NodeJS.ProcessEnv;
  repoRoot?: string;
}) {
  return {
    ref:
      params.env?.OPENCLAW_QA_REF?.trim() ||
      resolveQaEvidenceCheckoutRef(params.repoRoot) ||
      params.env?.GITHUB_SHA?.trim() ||
      null,
    os: process.platform,
    nodeVersion: process.version,
  };
}

export function captureQaEvidenceRuntimeIdentity(): QaEvidenceIdentity["runtime"] {
  return process.versions.bun
    ? { id: "bun", version: process.versions.bun }
    : { id: "node", version: process.version };
}

export async function captureQaEvidenceLaunchIdentity(
  repoRoot: string,
  params: { trustedCheckout?: boolean } = {},
): Promise<QaEvidenceIdentity> {
  const source = await captureQaEvidenceSourceIdentity(repoRoot, params).catch(() => null);
  return {
    source: {
      ref: source?.gitSha ?? null,
      integrity: source
        ? `git:${source.gitSha}${source.sourcePatchSha256 ? `+sha256:${source.sourcePatchSha256}` : ""}`
        : null,
    },
    runtime: captureQaEvidenceRuntimeIdentity(),
    package: null,
    protocol: null,
    accountRef: null,
    proofClass: null,
  };
}
