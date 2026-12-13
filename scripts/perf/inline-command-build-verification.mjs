import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pnpmLockfileDocuments } from "../lib/pnpm-lockfile-documents.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function verifyInlineCommandSource(cell) {
  const git = (args) =>
    execFileSync("git", args, {
      cwd: cell.cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  assert.match(cell.source ?? "", /^[a-f0-9]{40}$/u);
  assert.match(cell.tree ?? "", /^[a-f0-9]{40}$/u);
  assert.equal(git(["rev-parse", "HEAD"]), cell.source, "seeder source commit changed");
  assert.equal(git(["rev-parse", "HEAD^{tree}"]), cell.tree, "seeder source tree changed");
  assert.equal(
    git(["status", "--porcelain=v1", "--untracked-files=all"]),
    "",
    "seeder requires a clean pinned checkout",
  );
  const sourceLock = pnpmLockfileDocuments(
    await readFile(path.join(cell.cwd, "pnpm-lock.yaml"), "utf8"),
  ).dependencies;
  const installedLock = pnpmLockfileDocuments(
    await readFile(path.join(cell.cwd, "node_modules/.pnpm/lock.yaml"), "utf8"),
  ).dependencies;
  assert.equal(
    installedLock,
    sourceLock,
    "seeder installed dependencies differ from pinned source",
  );
  const build = JSON.parse(await readFile(path.join(cell.cwd, "dist/build-info.json"), "utf8"));
  assert.equal(build.commit, cell.source, "seeder runtime build differs from pinned source");
  return {
    dependencyLockSha256: sha(sourceLock),
    transcriptRuntimeSha256: sha(
      await readFile(path.join(cell.cwd, "dist/plugin-sdk/session-transcript-runtime.js")),
    ),
  };
}

export async function verifyInlineCommandBuilds(cells, comparisonPlan, candidateTree) {
  for (const cell of cells) {
    cell.commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: cell.cwd,
      encoding: "utf8",
    }).trim();
    const html = await readFile(path.join(cell.cwd, "dist/control-ui/index.html"));
    cell.indexSha256 = sha(html);
    cell.runtimeBuild = JSON.parse(
      await readFile(path.join(cell.cwd, "dist/build-info.json"), "utf8"),
    );
    cell.runtimeEntrySha256 = sha(await readFile(path.join(cell.cwd, "dist/index.js")));
    cell.sourceCommit = cell.source;
    assert.equal(cell.commit, cell.sourceCommit, "checkout must match the selected exact source");
    cell.liveOutputExpected = cell.inline;
    cell.tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: cell.cwd,
      encoding: "utf8",
    }).trim();
    if (comparisonPlan.mode === "history-recovery") {
      cell.seeder = await verifyInlineCommandSource(cell);
    }
    assert.equal(cell.tree, comparisonPlan.cells.find((entry) => entry.label === cell.label).tree);
    if (cell.role === "candidate") {
      assert.equal(
        cell.tree,
        candidateTree,
        "candidate transport tree must equal reviewed source tree",
      );
    }
    assert.equal(
      cell.runtimeBuild.commit,
      cell.sourceCommit,
      "Gateway runtime must identify selected original source",
    );
    cell.build = JSON.parse(
      html.toString().match(/globalThis\.OPENCLAW_CONTROL_UI_BUILD_INFO=(\{.*?\});<\/script>/su)[1],
    );
    assert.equal(
      cell.build.commit,
      cell.sourceCommit,
      "UI build must identify selected original source",
    );
    const require = createRequire(path.join(cell.cwd, "extensions/codex/package.json"));
    const codexPackage = require.resolve("@openai/codex/package.json");
    cell.codexVersion = JSON.parse(await readFile(codexPackage, "utf8")).version;
    const expectedCodex =
      comparisonPlan.mode === "history-recovery"
        ? JSON.parse(await readFile(path.join(cell.cwd, "extensions/codex/package.json"), "utf8"))
            .dependencies["@openai/codex"]
        : "0.164.0";
    assert.equal(
      cell.codexVersion,
      expectedCodex,
      "all revisions must use the pinned native binary",
    );
    cell.launcher = path.join(path.dirname(codexPackage), "bin/codex.js");
    cell.launcherSha256 = sha(await readFile(cell.launcher));
    assert.equal(process.arch, "x64", "This workload pins the Linux x64 native package");
    const nativeRequire = createRequire(codexPackage);
    cell.binary = path.join(
      path.dirname(nativeRequire.resolve("@openai/codex-linux-x64/package.json")),
      "vendor/x86_64-unknown-linux-musl/bin/codex",
    );
    cell.binarySha256 = sha(await readFile(cell.binary));
    cell.nativeVersion = execFileSync(cell.launcher, ["--version"], { encoding: "utf8" }).trim();
    assert(cell.nativeVersion.includes(cell.codexVersion));
  }
  for (const cell of cells) {
    assert.equal(cell.codexVersion, cells[0].codexVersion);
    assert.equal(cell.launcherSha256, cells[0].launcherSha256);
    assert.equal(cell.binarySha256, cells[0].binarySha256);
  }
}
