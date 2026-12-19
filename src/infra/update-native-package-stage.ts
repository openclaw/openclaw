import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { sha256Hex } from "./crypto-digest.js";
import { resolveBunGlobalInstallOwner } from "./detect-package-manager.js";
import { ignoreMissingPath as ignoreMissingUpdateCandidateFile } from "./errno.js";
import { hasErrnoCode } from "./errors.js";
import { resolvePackageUpdateLauncherNames } from "./package-update-launcher-names.js";
import { mergePathPrepend } from "./path-prepend.js";
import type { ResolvedGlobalInstallTarget } from "./update-global.js";
import { resolveNativePackageProjectRoot } from "./update-native-package-owner.js";
import { resolvePnpmCandidateEnv } from "./update-package-manager.js";
import {
  relocateRuntimeLauncher,
  relocateRuntimeSymlink,
  relocateRuntimeTree,
  type RuntimeRelocation,
} from "./update-runtime-relocation.js";

export type NativePackageStage = {
  projectRoot: string;
  liveProjectRoot: string;
  binDir: string;
  liveBinDir: string;
  globalRoot: string;
  env: NodeJS.ProcessEnv;
  configArgs: string[];
  assertUnchanged: () => Promise<void>;
};

export class NativePackageRollbackError extends Error {
  readonly reason = "rollback-project-changed";
}

async function nativeProjectFingerprint(
  root: string,
  excludePackage?: string,
): Promise<Map<string, string>> {
  const fingerprint = new Map<string, string>();
  const record = (file: string, value: string) => {
    fingerprint.set(path.relative(root, file), sha256Hex(value));
  };
  const manifests = new Set([
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "bun.lock",
    "bun.lockb",
    ".npmrc",
    ".pnpmfile.cjs",
    "bunfig.toml",
  ]);
  async function visit(directory: string, depth: number): Promise<void> {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(directory, entry.name);
      if (entry.name === "node_modules") {
        if (excludePackage) {
          await packages(file);
        }
      } else if (entry.isSymbolicLink()) {
        record(file, await fs.readlink(file));
      } else if (entry.isFile() && manifests.has(entry.name)) {
        record(file, await fs.readFile(file, "base64"));
      } else if (
        entry.isDirectory() &&
        (depth === 1 || (depth === 0 && /^v?\d+$/u.test(entry.name)))
      ) {
        await visit(file, depth + 1);
      }
    }
  }
  async function packages(directory: string, scope = ""): Promise<void> {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const name = `${scope}${entry.name}`;
      if (entry.name.startsWith(".") || name === excludePackage) {
        continue;
      }
      const file = path.join(directory, entry.name);
      if (!scope && entry.name.startsWith("@") && entry.isDirectory()) {
        await packages(file, `${entry.name}/`);
      } else if (entry.isSymbolicLink()) {
        record(file, await fs.readlink(file));
      } else {
        const manifest = await fs
          .readFile(path.join(file, "package.json"), "base64")
          .catch((error: unknown) => {
            if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
              return "";
            }
            throw error;
          });
        record(file, manifest);
      }
    }
  }
  await visit(root, 0);
  return fingerprint;
}

export function resolveNativeInstallSpecFromCwd(
  spec: string,
  packageName: string,
  sourceCwd: string,
  manager: "pnpm" | "bun",
): string {
  const trimmed = spec.trim();
  const aliasPrefix = `${packageName.trim()}@`;
  const hasAlias = trimmed.toLowerCase().startsWith(aliasPrefix.toLowerCase());
  const targetSpec = hasAlias ? trimmed.slice(aliasPrefix.length).trim() : trimmed;
  const windowsPath = /^[a-z]:[\\/]/iu.test(sourceCwd) || sourceCwd.startsWith("\\\\");
  const paths = windowsPath ? path.win32 : path;
  const localProtocol = /^(file:|git\+file:|link:)(.*)$/iu.exec(targetSpec);
  if (localProtocol) {
    const protocol = localProtocol[1] ?? "";
    if (manager === "bun" && protocol.toLowerCase() === "link:") {
      return spec;
    }
    const target = localProtocol[2]?.trim() ?? "";
    const fragmentIndex = protocol.toLowerCase() === "git+file:" ? target.indexOf("#") : -1;
    const targetPath = fragmentIndex >= 0 ? target.slice(0, fragmentIndex) : target;
    const fragment = fragmentIndex >= 0 ? target.slice(fragmentIndex) : "";
    const resolvedTarget =
      targetPath &&
      !/^~[\\/]/u.test(targetPath) &&
      !path.isAbsolute(targetPath) &&
      !path.win32.isAbsolute(targetPath)
        ? paths.resolve(sourceCwd, targetPath)
        : targetPath;
    if (protocol.toLowerCase() === "git+file:") {
      return resolvedTarget === targetPath
        ? spec
        : `${hasAlias ? aliasPrefix : ""}git+${pathToFileURL(resolvedTarget, { windows: windowsPath }).href}${fragment}`;
    }
    return `${aliasPrefix}${protocol}${resolvedTarget}`;
  }
  const isPath =
    /^(?:\.{1,2}|~)(?:[\\/]|$)/u.test(targetSpec) ||
    path.isAbsolute(targetSpec) ||
    path.win32.isAbsolute(targetSpec);
  if (
    !isPath &&
    (hasAlias || /[:@]/u.test(targetSpec) || !/\.(?:tgz|tar\.gz)$/iu.test(targetSpec))
  ) {
    return spec;
  }
  const target =
    isPath && !/^\.{1,2}(?:[\\/]|$)/u.test(targetSpec)
      ? targetSpec
      : paths.resolve(sourceCwd, targetSpec);
  const protocol = manager === "bun" || /\.(?:tgz|tar\.gz|tar)$/iu.test(target) ? "file" : "link";
  return `${aliasPrefix}${protocol}:${target}`;
}

export async function prepareNativePackageStage(params: {
  installTarget: ResolvedGlobalInstallTarget;
  packageName: string;
  installSpec: string;
  env?: NodeJS.ProcessEnv;
  globalBinDir?: string | null;
}): Promise<NativePackageStage | null> {
  const { installTarget } = params;
  if (installTarget.manager === "npm" || !installTarget.globalRoot) {
    return null;
  }
  if (installTarget.manager === "bun" && process.platform === "win32") {
    throw new Error(
      "Bun Windows binary launchers cannot be relocated by the staged updater. " +
        `Run \`bun add -g --trust ${params.installSpec}\` manually, then \`openclaw gateway restart\`; verify with \`openclaw update status\`.`,
    );
  }
  const env =
    installTarget.manager === "pnpm"
      ? resolvePnpmCandidateEnv(params.env ?? process.env, ".pnpm")
      : { ...(params.env ?? process.env) };
  const bunOwner =
    installTarget.manager === "bun"
      ? resolveBunGlobalInstallOwner(installTarget.packageRoot, env)
      : null;
  const ownerRoot = resolveNativePackageProjectRoot(installTarget, env);
  const liveBinDir = params.globalBinDir?.trim();
  if (!ownerRoot || !liveBinDir) {
    throw new Error(
      `Unable to resolve the native ${installTarget.manager} project and bin directories before staging.`,
    );
  }
  const liveProjectRoot = await fs.realpath(ownerRoot);
  const fingerprint = await nativeProjectFingerprint(liveProjectRoot);
  const projectRoot = await fs.mkdtemp(
    path.join(
      path.dirname(liveProjectRoot),
      `.${path.basename(params.packageName)}-update-native-`,
    ),
  );
  let binDir: string | undefined;
  try {
    binDir = await fs.mkdtemp(`${projectRoot}.bin-`);
    await fs.cp(liveProjectRoot, projectRoot, { recursive: true, verbatimSymlinks: true });
    await fs.chmod(projectRoot, (await fs.stat(liveProjectRoot)).mode);
    const relocations: RuntimeRelocation[] = [
      {
        sourceRoot: liveProjectRoot,
        destinationRoot: projectRoot,
        sourceAliases: [ownerRoot],
      },
    ];
    if (
      installTarget.manager === "pnpm" &&
      path.basename(installTarget.globalRoot) === "node_modules"
    ) {
      const privateStore = path.join(
        projectRoot,
        path.relative(ownerRoot, path.dirname(installTarget.globalRoot)),
        ".pnpm",
      );
      const store = await fs.lstat(privateStore).catch(ignoreMissingUpdateCandidateFile);
      if (store?.isSymbolicLink()) {
        const sourceRoot = await fs.realpath(privateStore);
        await fs.unlink(privateStore);
        await fs.cp(sourceRoot, privateStore, { recursive: true, verbatimSymlinks: true });
        relocations.unshift({ sourceRoot, destinationRoot: privateStore });
      }
    }
    await relocateRuntimeTree(projectRoot, liveProjectRoot, projectRoot, relocations);
    const configArgs =
      installTarget.manager === "pnpm"
        ? [`--config.global-dir=${projectRoot}`, `--config.global-bin-dir=${binDir}`]
        : [];
    if (installTarget.manager === "pnpm") {
      env.pnpm_config_global_bin_dir = binDir;
      env.PNPM_CONFIG_GLOBAL_BIN_DIR = binDir;
    }
    if (installTarget.manager === "bun") {
      env.BUN_INSTALL_GLOBAL_DIR = projectRoot;
      env.BUN_INSTALL_BIN = binDir;
      if (bunOwner?.bunInstall) {
        env.BUN_INSTALL = bunOwner.bunInstall;
      }
    }
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = mergePathPrepend(env[pathKey], [binDir]);
    return {
      projectRoot,
      liveProjectRoot,
      binDir,
      liveBinDir: path.resolve(liveBinDir),
      globalRoot: path.join(projectRoot, path.relative(ownerRoot, installTarget.globalRoot)),
      env,
      configArgs,
      assertUnchanged: async () => {
        if (!isDeepStrictEqual(await nativeProjectFingerprint(liveProjectRoot), fingerprint)) {
          throw new Error(
            "The native global installation changed before activation; retry the update.",
          );
        }
      },
    };
  } catch (error) {
    await fs.rm(projectRoot, { recursive: true, force: true });
    if (binDir) {
      await fs.rm(binDir, { recursive: true, force: true });
    }
    throw error;
  }
}

export async function finalizeNativePackageStage(
  stage: NativePackageStage,
  packageName: string,
): Promise<() => Promise<void>> {
  await stage.assertUnchanged();
  const relocations = [{ sourceRoot: stage.projectRoot, destinationRoot: stage.liveProjectRoot }];
  await relocateRuntimeTree(
    stage.projectRoot,
    stage.projectRoot,
    stage.liveProjectRoot,
    relocations,
  );
  const entries = await fs.readdir(stage.binDir, { withFileTypes: true });
  const published = new Set(
    resolvePackageUpdateLauncherNames(
      packageName,
      entries.map((entry) => entry.name),
    ),
  );
  for (const entry of entries) {
    const file = path.join(stage.binDir, entry.name);
    const destinationFile = path.join(stage.liveBinDir, entry.name);
    if (entry.isSymbolicLink()) {
      await relocateRuntimeSymlink(file, file, destinationFile, relocations);
    } else if (entry.isFile()) {
      await relocateRuntimeLauncher(file, file, destinationFile, relocations);
    } else {
      continue;
    }
    if (!published.has(entry.name)) {
      continue;
    }
    const content = entry.isSymbolicLink()
      ? await fs.readlink(file)
      : await fs.readFile(file, "utf8");
    if (content.includes(path.basename(stage.projectRoot))) {
      throw new Error(
        `The staged ${entry.name} launcher still points into the update stage after relocation; the installation was left unchanged. ` +
          `To install the update directly, run \`pnpm add -g --allow-build=${packageName} ${packageName}@<version>\` as the account that owns this install, then \`openclaw gateway install --force\` and \`openclaw gateway restart\`. ` +
          "Run `openclaw triage` to diagnose the launcher.",
      );
    }
  }
  const fingerprint = await nativeProjectFingerprint(stage.projectRoot, packageName);
  return async () => {
    const current = await nativeProjectFingerprint(stage.liveProjectRoot, packageName);
    const changed = [...new Set([...fingerprint.keys(), ...current.keys()])].filter(
      (name) => fingerprint.get(name) !== current.get(name),
    );
    if (changed.length) {
      const names = [...new Set(changed.map((name) => path.basename(name)))].toSorted();
      const summary = names
        .slice(0, 20)
        .map((name) => name.slice(0, 80))
        .join(", ");
      throw new NativePackageRollbackError(
        `Global project changed since staging: ${summary}${names.length > 20 ? ", …" : ""}`,
      );
    }
  };
}
