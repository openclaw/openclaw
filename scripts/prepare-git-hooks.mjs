import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveRuntimeBootstrapToolingEntrypointUrl } from "../runtime-process-bootstrap.generated.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PACKAGE_ROOT = join(scriptDir, "..");

export function configurePrepareGitHooks(params = {}) {
  const cwd = params.cwd ?? DEFAULT_PACKAGE_ROOT;
  const exists = params.existsSync ?? existsSync;
  const gitBin = params.gitBin ?? "git";
  const spawn = params.spawnSync ?? spawnSync;
  const warn = params.warn ?? console.warn;
  const runGit = (args) =>
    spawn(gitBin, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  if (!exists(join(cwd, "git-hooks"))) {
    return { configured: false, reason: "missing-hooks-dir" };
  }

  const worktree = runGit(["rev-parse", "--is-inside-work-tree"]);
  if (worktree.error?.code === "ENOENT") {
    return { configured: false, reason: "missing-git" };
  }
  if (worktree.status !== 0 || String(worktree.stdout ?? "").trim() !== "true") {
    return { configured: false, reason: "not-worktree" };
  }

  const existing = runGit(["config", "--get", "core.hooksPath"]);
  if (existing.status === 0) {
    return { configured: false, reason: "already-configured" };
  }
  const configured =
    existing.status === 1
      ? runGit(["config", "--worktree", "core.hooksPath", "git-hooks"])
      : existing;
  if (configured.error?.code === "ENOENT") {
    return { configured: false, reason: "missing-git" };
  }
  if (configured.status !== 0) {
    const stderr = String(configured.stderr ?? "").trim();
    warn(`[prepare] could not configure git hooks${stderr ? `: ${stderr}` : ""}`);
    return { configured: false, reason: "config-failed" };
  }

  return { configured: true, reason: "configured" };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  // A source checkout copies bundled skills directly into agent workspaces.
  // Prepared packs consume the bytes already verified by prepack, without compiler dependencies.
  if (
    process.env.OPENCLAW_PREPACK_PREPARED?.trim() !== "1" &&
    existsSync(join(DEFAULT_PACKAGE_ROOT, "scripts/skill-creator.mjs")) &&
    existsSync(join(DEFAULT_PACKAGE_ROOT, "skills/skill-creator/SKILL.md"))
  ) {
    execFileSync(process.execPath, [join(scriptDir, "prepare-skill-creator.mjs")], {
      stdio: "inherit",
    });
  }
  if (existsSync(join(DEFAULT_PACKAGE_ROOT, "src/state/openclaw-state-schema.sql"))) {
    const generated = spawnSync(
      process.execPath,
      [fileURLToPath(resolveRuntimeBootstrapToolingEntrypointUrl("kyselyTypes"))],
      {
        stdio: "inherit",
      },
    );
    if (generated.error) {
      throw generated.error;
    }
    if (generated.status !== 0) {
      process.exit(generated.status ?? 1);
    }
  }
  if (!process.env.CI) {
    configurePrepareGitHooks();
  }
  if (existsSync(join(DEFAULT_PACKAGE_ROOT, "scripts/native-protocol-inputs.json"))) {
    const { prepareProtocolValidators } = await import("./prepare-protocol-validators.mjs");
    prepareProtocolValidators("available");
    const { prepareNativeProtocol } = await import("./prepare-native-protocol.mjs");
    await prepareNativeProtocol();
  }
}
