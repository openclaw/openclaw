import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const generator = "scripts/generate-gateway-validators.mts";
const gatewayProtocolPackage = "gateway-protocol";
const packageSource = `packages/${gatewayProtocolPackage}/src`;
const artifact = "packages/gateway-protocol/src/compiled/protocol.generated/predicates.js";
const surfaceSchema = "packages/gateway-protocol/src/schema/worker-gateway-tool.ts";
const node = resolveTestNodeExecPath();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

/**
 * The committed predicates are the compiled form of the protocol schema, and the repository
 * generator in check mode is the guard that keeps them current (pnpm gateway:validators:check).
 * This test runs that guard against a scratch copy of the generator and its schema tree, so it
 * measures the guard itself: the committed artifact passes, a stale artifact fails, and a schema
 * change without regeneration fails. A stale artifact is exactly the drift that made the compiled
 * predicate reject a schema-valid worker hello while the schema walker listed no field.
 */
it("rejects a stale predicates artifact and accepts the committed one", async () => {
  const root = tempDirs.make("gateway-validators-");
  // The schema modules the generator discovers at run time import their sibling packages
  // relatively, so every package stays reachable; only the scanned package is a real copy, so
  // the artifact under test is the worktree one.
  fs.mkdirSync(path.join(root, "packages"), { recursive: true });
  for (const entry of fs.readdirSync(path.join(repoRoot, "packages"))) {
    if (entry === gatewayProtocolPackage) {
      continue;
    }
    fs.symlinkSync(
      path.join(repoRoot, "packages", entry),
      path.join(root, "packages", entry),
      "dir",
    );
  }
  fs.cpSync(path.join(repoRoot, packageSource), path.join(root, packageSource), {
    recursive: true,
  });
  const closure = await build({
    absWorkingDir: repoRoot,
    entryPoints: [generator],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    write: false,
    metafile: true,
  });
  for (const input of Object.keys(closure.metafile!.inputs)) {
    const destination = path.join(root, input);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, input), destination);
  }
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  // One link covers the toolchain and the workspace packages the schema modules import.
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(root, "node_modules"), "dir");

  const run = (...args: string[]) =>
    spawnSync(
      node,
      ["--import", path.join(repoRoot, "scripts/tsx.mjs"), path.join(root, generator), ...args],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, TSX_TSCONFIG_PATH: path.join(repoRoot, "tsconfig.json") },
      },
    );

  const committedArtifact = fs.readFileSync(path.join(root, artifact), "utf8");
  const committed = run("--check");
  expect(committed.status, committed.stdout + committed.stderr).toBe(0);

  // The allowlist as the incident shipped it: the declared field is not recognised.
  const staleArtifact = committedArtifact.replace("|^pathScopePolicy$", "");
  expect(staleArtifact).not.toBe(committedArtifact);
  fs.writeFileSync(path.join(root, artifact), staleArtifact);
  const stale = run("--check");
  expect(stale.status, stale.stdout + stale.stderr).toBe(1);
  expect(stale.stderr).toContain("predicates.js is stale; run pnpm gateway:validators:gen");

  // Restoring the artifact clears the failure: the guard reads the state, not the scratch path.
  fs.writeFileSync(path.join(root, artifact), committedArtifact);
  const restored = run("--check");
  expect(restored.status, restored.stdout + restored.stderr).toBe(0);

  // The same failure one step earlier: the schema moves, the committed artifact does not.
  const schemaPath = path.join(root, surfaceSchema);
  const schema = fs.readFileSync(schemaPath, "utf8");
  expect(schema).toContain("pathScopePolicy: Type.Optional(");
  fs.writeFileSync(
    schemaPath,
    schema.replace("pathScopePolicy: Type.Optional(", "pathScopeScratchProbe: Type.Optional("),
  );
  const drift = run("--check");
  expect(drift.status, drift.stdout + drift.stderr).toBe(1);
  expect(drift.stderr).toContain("is stale; run pnpm gateway:validators:gen");
}, 300_000);
