import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import { isSupportedPatchedMcpVersion, PATCHED_MCP_NAME } from "./package-bundled-mcp.mts";
import { pnpmLockfileDocuments } from "./pnpm-lockfile-documents.mjs";
import { isRecord } from "./record-shared.mjs";

const ORIGINAL_PATCH = "1512760e206b35bf417387b18d4c1a5d0f68e2ffeef994cb733c9e02ba4eba92";
const CURRENT_PATCH = "f9f9c0151fd89225cbb58dea8b62f2b6b9a892ee02ab0115f5479314b84d2d44";

export function readQualificationMcpSource(
  sha: string,
  cwd = process.cwd(),
  mode: "checkout" | "artifact" = "checkout",
) {
  const git = (...args: string[]) =>
    execFileSync("git", ["--no-replace-objects", ...args], {
      cwd,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  if (
    !/^[0-9a-f]{40}$/u.test(sha) ||
    git("rev-parse", "--verify", mode === "checkout" ? "HEAD" : `${sha}^{commit}`)
      .toString()
      .trim() !== sha
  ) {
    throw new Error("Qualification source SHA must match the selected checkout");
  }
  const blob = (file: string) => git("cat-file", "blob", `${sha}:${file}`);
  const pkg: unknown = JSON.parse(blob("package.json").toString());
  if (
    !isRecord(pkg) ||
    pkg.name !== "openclaw" ||
    typeof pkg.version !== "string" ||
    !pkg.version ||
    !isRecord(pkg.dependencies) ||
    !isSupportedPatchedMcpVersion(pkg.dependencies[PATCHED_MCP_NAME])
  ) {
    throw new Error("Missing qualification source package or browser MCP pin");
  }
  const source = { sha, version: pkg.version, mcpVersion: pkg.dependencies[PATCHED_MCP_NAME] };
  if (source.mcpVersion !== "1.12.0") {
    return { ...source, originalMcp112: false };
  }
  const key = `${PATCHED_MCP_NAME}@${source.mcpVersion}`;
  const patch = `patches/${key}.patch`;
  const digest = createHash("sha256").update(blob(patch)).digest("hex");
  if (digest !== ORIGINAL_PATCH && digest !== CURRENT_PATCH) {
    throw new Error("Unknown qualification source browser MCP patch");
  }
  const workspace = parseDocument(blob("pnpm-workspace.yaml").toString());
  const lock = parseDocument(pnpmLockfileDocuments(blob("pnpm-lock.yaml").toString()).dependencies);
  const dependency = ["importers", ".", "dependencies", PATCHED_MCP_NAME];
  const resolution = `${source.mcpVersion}(patch_hash=${digest})`;
  if (
    workspace.errors.length ||
    lock.errors.length ||
    workspace.getIn(["patchedDependencies", key]) !== patch ||
    lock.getIn(["patchedDependencies", key]) !== digest ||
    lock.getIn([...dependency, "specifier"]) !== source.mcpVersion ||
    lock.getIn([...dependency, "version"]) !== resolution ||
    !lock.hasIn(["snapshots", `${PATCHED_MCP_NAME}@${resolution}`])
  ) {
    throw new Error("Qualification source browser MCP patch and lock disagree");
  }
  return { ...source, originalMcp112: digest === ORIGINAL_PATCH };
}
