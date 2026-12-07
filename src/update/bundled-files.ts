// Runs before check-release loads anything from node_modules: imports stay on node: built-ins,
// the archive and exec owners.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { PACKAGE_BUNDLED_CONTENT_INVENTORY_RELATIVE_PATH } from "../../scripts/lib/package-dist-inventory-contract.mts";
import { extractArchive } from "../infra/archive.js";
import { isMissingPathError } from "../infra/errno.js";
import { resolveNpmCommand } from "../infra/npm-command.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { resolveUpdateNodeNpm, withUpdateNodePath } from "./npm.js";

type BundledFile = { path: string; sha256: string };

async function changedFiles(root: string, inventory: BundledFile[]): Promise<BundledFile[]> {
  const changed = await Promise.all(
    inventory.map(async (file) => {
      try {
        const bytes = await fs.readFile(path.join(root, file.path));
        return createHash("sha256").update(bytes).digest("hex") === file.sha256 ? null : file;
      } catch {
        // Missing, or a directory where the file was: the restore reports the real cause.
        return file;
      }
    }),
  );
  return changed.filter((file) => file !== null);
}

/**
 * Updaters through 2026.12.2 install the staged package as an npm project. npm then replaces
 * the bundled dependencies with registry copies, which drops the files our patches add.
 * Restore those files from the release's own archive. Returns how many files were restored.
 */
export async function restoreBundledFiles(params: {
  root: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}): Promise<number> {
  const { root, env } = params;
  let inventory: BundledFile[];
  try {
    inventory = JSON.parse(
      await fs.readFile(path.join(root, PACKAGE_BUNDLED_CONTENT_INVENTORY_RELATIVE_PATH), "utf8"),
    );
  } catch (error) {
    // Source builds have no packed inventory.
    if (isMissingPathError(error)) {
      return 0;
    }
    throw error;
  }
  const changed = await changedFiles(root, inventory);
  if (!changed.length) {
    return 0;
  }
  const deadline = Date.now() + params.timeoutMs;
  const manifest: { name: string; version: string } = JSON.parse(
    await fs.readFile(path.join(root, "package.json"), "utf8"),
  );
  // The updater packed this spec moments ago, so npm's cache usually serves it offline.
  // A relative archive path in the variable resolved against the updater's cwd, not ours.
  const spec = env.OPENCLAW_UPDATE_PACKAGE_SPEC?.trim() || `${manifest.name}@${manifest.version}`;
  const work = await fs.mkdtemp(path.join(root, ".bundled-restore-"));
  try {
    const packed = await runCommandWithTimeout(
      [
        ...(process.versions.bun
          ? resolveNpmCommand([])
          : [resolveUpdateNodeNpm(process.execPath, env)]),
        "pack",
        spec,
        "--prefer-offline",
        "--ignore-scripts",
        "--quiet",
      ],
      {
        cwd: work,
        baseEnv: process.versions.bun ? env : withUpdateNodePath(process.execPath, env),
        timeoutMs: params.timeoutMs,
        killProcessTree: true,
      },
    );
    if (packed.code !== 0 || packed.killed || packed.signal) {
      throw new Error(
        `npm pack ${spec} failed: ${(packed.stderr || packed.stdout).trim().slice(-2000)}`,
      );
    }
    const archives = (await fs.readdir(work)).filter((name) => name.endsWith(".tgz"));
    if (archives.length !== 1) {
      throw new Error(`npm pack ${spec} did not produce one package archive`);
    }
    const wanted = new Set(changed.map((file) => `package/${file.path}`));
    const extracted = path.join(work, "package");
    await fs.mkdir(extracted);
    await extractArchive({
      archivePath: path.join(work, archives[0]!),
      destDir: extracted,
      kind: "tar",
      tarGzip: true,
      stripComponents: 1,
      durable: false,
      timeoutMs: Math.max(1, deadline - Date.now()),
      entryFilter: (entry) =>
        entry.kind === "file" && wanted.has(entry.path) ? "extract" : "skip",
      onFiltered: "skip-entry",
    });
    const unusable = await changedFiles(extracted, changed);
    if (unusable.length) {
      throw new Error(
        `the archive from ${spec} does not contain this release's ${unusable[0]!.path}`,
      );
    }
    for (const file of changed) {
      const target = path.join(root, file.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(path.join(extracted, file.path), target);
    }
    return changed.length;
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}
