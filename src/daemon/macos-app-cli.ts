import fs from "node:fs";
import path from "node:path";
import { readRegularFile } from "@openclaw/fs-safe/advanced";
import { isExecutableFile, resolveExecutableFromPathEnv } from "../infra/executable-path.js";
import { servingGitReleaseSlot } from "../infra/git-release-paths.js";
import { readInstallOwner } from "../infra/install-owner.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
import { splitShellArgs } from "../utils/shell-argv.js";
import { isDisposableInstallPath } from "./durable-service-entrypoint.js";
import { resolveGatewayStateDir } from "./paths.js";
import { getMinimalServicePathPartsFromEnv } from "./service-env.js";
import type { GatewayServiceCommandSnapshot } from "./service-types.js";

export async function resolveMacosAppCliBinDir(params: {
  root: string | null;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<string | undefined> {
  if (
    (params.platform ?? process.platform) !== "darwin" ||
    !params.root ||
    (await readInstallOwner(params.root))?.owner !== "macos-app"
  ) {
    return undefined;
  }
  try {
    const state = resolveGatewayStateDir(params.env);
    const runtime = fs.realpathSync.native(path.join(state, "runtime"));
    const root = fs.realpathSync.native(params.root);
    const seed = path.relative(runtime, root).split(path.sep);
    const slot = servingGitReleaseSlot(path.join(state, "git-install"));
    if (
      !(
        seed.length === 4 &&
        !seed[0]?.startsWith(".") &&
        seed.slice(1).join("/") === "lib/node_modules/openclaw"
      ) &&
      readPackageReleaseSlotSync(slot)?.releaseRoot !== root
    ) {
      return undefined;
    }
    const current = path.join(state, "runtime/current");
    const packageRoot = path.join(current, "lib/node_modules/openclaw");
    const launcher = path.join(state, "bin/openclaw");
    if (
      (await readInstallOwner(packageRoot))?.owner !== "macos-app" ||
      !isExecutableFile(launcher) ||
      isDisposableInstallPath(fs.realpathSync.native(path.dirname(launcher)))
    ) {
      return undefined;
    }
    const text = (await readRegularFile({ filePath: launcher, maxBytes: 16_384 })).buffer.toString(
      "utf8",
    );
    const releaseLauncher = path.join(state, "git-install/openclaw-launcher.mjs");
    if (fs.existsSync(releaseLauncher)) {
      const { isManagedReleaseLauncher } = await import("../update/launcher.js");
      const selectedRoot = fs.realpathSync.native(slot);
      const selected = path.join(state, "git-install/openclaw/openclaw.mjs");
      const legacy = path.join(state, "git-install/lib/node_modules/openclaw/openclaw.mjs");
      if (
        !(await isManagedReleaseLauncher(releaseLauncher, params.env)) ||
        (await readInstallOwner(selectedRoot))?.owner !== "macos-app" ||
        fs.realpathSync.native(fs.existsSync(selected) ? selected : legacy) !==
          fs.realpathSync.native(path.join(selectedRoot, "openclaw.mjs")) ||
        !isExecutableFile(path.join(state, "runtime/service/bun")) ||
        !/\$\{?OPENCLAW_LAUNCHER_IPC\b/u.test(text)
      ) {
        return undefined;
      }
    } else if (fs.realpathSync.native(packageRoot) !== root) {
      return undefined;
    }
    const command = text.trimEnd().split("\n").at(-1);
    const suffix = ' "$@"';
    const args = command?.endsWith(suffix)
      ? splitShellArgs(command.slice(0, -suffix.length), { rejectShellSyntax: true })
      : null;
    return text.startsWith("#!/bin/sh\n# OpenClaw.app managed CLI (bundled runtime)\n") &&
      args?.length === 3 &&
      args[0] === "exec" &&
      args[1] === path.join(current, "bin/bun") &&
      args[2] === path.join(packageRoot, "openclaw.mjs")
      ? path.dirname(launcher)
      : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveMacosAppServicePath(
  params: Parameters<typeof resolveMacosAppCliBinDir>[0] & {
    command: GatewayServiceCommandSnapshot;
  },
): Promise<string | undefined> {
  const bin = await resolveMacosAppCliBinDir(params);
  const servicePath = params.command.environment?.PATH;
  if (!bin || servicePath?.split(":").includes(bin)) {
    return servicePath;
  }
  const defaults = getMinimalServicePathPartsFromEnv({ platform: "darwin", env: params.env });
  if (!servicePath?.trim()) {
    return [bin, ...defaults].join(":");
  }
  const existing = resolveExecutableFromPathEnv("openclaw", servicePath, params.env, {
    cwd: params.command.workingDirectory ?? "/",
    useCache: false,
  });
  if (existing && !defaults.includes(path.dirname(existing))) {
    return servicePath;
  }
  return `${bin}:${servicePath}`;
}
