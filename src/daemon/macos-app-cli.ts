import fs from "node:fs";
import path from "node:path";
import { readRegularFile } from "@openclaw/fs-safe/advanced";
import { normalizeProfileName } from "../cli/profile-utils.js";
import { isExecutableFile } from "../infra/executable-path.js";
import { servingGitReleaseSlot } from "../infra/git-release-paths.js";
import { readInstallOwner } from "../infra/install-owner.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
import { shellEscapeBackslash as quote } from "../shared/shell-quote.js";
import { isDisposableInstallPath } from "./durable-service-entrypoint.js";
import { resolveGatewayStateDir } from "./paths.js";
import { getMinimalServicePathPartsFromEnv } from "./service-env.js";
import {
  hasNonRuntimeCli,
  resolveAppPathBootstrap,
  runtimeCliPaths,
} from "./service-path-policy.js";
import type { GatewayServiceCommandSnapshot, GatewayServiceEnv } from "./service-types.js";

export function macosAppCliScripts(state: string, profile: string) {
  const current = path.join(state, "runtime/current");
  const packageRoot = path.join(current, "lib/node_modules/openclaw");
  const serviceBun = path.join(state, "runtime/service/bun");
  const library = quote(path.join(current, "lib/libsqlite3.dylib"));
  const selected = path.join(state, "git-install/openclaw/openclaw.mjs");
  const legacy = path.join(state, "git-install/lib/node_modules/openclaw/openclaw.mjs");
  const releaseLauncher = path.join(state, "git-install/openclaw-launcher.mjs");
  const signature = "#!/bin/sh\n# OpenClaw.app managed CLI (bundled runtime)\n";
  const profileLine = `export OPENCLAW_PROFILE="\${OPENCLAW_PROFILE:-${profile}}"\n`;
  const terminal = `export OPENCLAW_SQLITE_LIBRARY=${library}
exec ${quote(path.join(current, "bin/bun"))} ${quote(path.join(packageRoot, "openclaw.mjs"))} "$@"
`;
  const service = `if [ "\${OPENCLAW_SERVICE_MARKER:-}" = openclaw ] && [ "\${OPENCLAW_SERVICE_KIND:-gateway}" = gateway ] && [ "\${OPENCLAW_LAUNCHER_IPC:-}" = 1 ] && [ -x ${quote(serviceBun)} ] && [ -f ${quote(releaseLauncher)} ]; then
  if [ -z "\${OPENCLAW_SQLITE_LIBRARY:-}" ]; then
    export OPENCLAW_SQLITE_LIBRARY=${library}
  fi
  for entry in ${quote(selected)} ${quote(legacy)}; do
    if [ -f "$entry" ]; then
      OPENCLAW_RELEASE_LAUNCHER_FORWARDED=1 exec ${quote(serviceBun)} "$entry" "$@"
    fi
  done
fi
`;
  const legacyProfile = profile === "default" ? "" : `export OPENCLAW_PROFILE=${quote(profile)}\n`;
  return {
    packageRoot,
    serviceBun,
    releaseLauncher,
    selected,
    legacy,
    script: signature + profileLine + service + terminal,
    previous: [signature + profileLine + terminal, signature + legacyProfile + terminal],
  };
}

export function macosAppCliDispatch(root: string, env: NodeJS.ProcessEnv, dirs: readonly string[]) {
  const state = resolveGatewayStateDir(env);
  const runtime = path.isAbsolute(process.argv0) ? process.argv0 : process.execPath;
  const siblings = runtimeCliPaths(runtime, process.execPath)
    .map((file) => `[ "$cli" -ef ${quote(file)} ]`)
    .join(" || ");
  const cli = macosAppCliScripts(state, normalizeProfileName(env.OPENCLAW_PROFILE) ?? "default");
  const entry = fs.realpathSync.native(path.join(root, "openclaw.mjs"));
  const matches = [cli.script, ...cli.previous]
    .map((script) => `printf '%s' ${quote(script)} | /usr/bin/cmp -s - "$profile"`)
    .join(" || ");
  return `profile=${quote(path.join(state, "bin/openclaw"))}
use_profile_cli() {
  if [ "$cli" -ef "$profile" ]; then return 0; fi
  ${siblings} || return 1
  for dir in ${dirs.map(quote).join(" ")}; do
    [ "$dir/openclaw" -ef "$profile" ] && return 0
  done
  return 1
}
if use_profile_cli &&
   [ -f "$profile" ] && [ -x "$profile" ] && [ ! -L "$profile" ] && { ${matches}; }; then
  OPENCLAW_RELEASE_LAUNCHER_FORWARDED=1 exec ${quote(process.execPath)} ${quote(entry)} "$@"
fi`;
}

export async function resolveMacosAppCliBinDir(params: {
  root: string | null;
  env: NodeJS.ProcessEnv;
}): Promise<string | undefined> {
  if (!params.root || (await readInstallOwner(params.root))?.owner !== "macos-app") {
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
    const profile = normalizeProfileName(params.env.OPENCLAW_PROFILE) ?? "default";
    const cli = macosAppCliScripts(state, profile);
    const launcher = path.join(state, "bin/openclaw");
    if (
      (await readInstallOwner(cli.packageRoot))?.owner !== "macos-app" ||
      !isExecutableFile(launcher) ||
      isDisposableInstallPath(fs.realpathSync.native(path.dirname(launcher)))
    ) {
      return undefined;
    }
    const text = (await readRegularFile({ filePath: launcher, maxBytes: 16_384 })).buffer.toString(
      "utf8",
    );
    if (fs.existsSync(cli.releaseLauncher)) {
      if (text !== cli.script || !isExecutableFile(cli.serviceBun)) {
        return undefined;
      }
      const { isManagedReleaseLauncher } = await import("../update/launcher.js");
      const selectedRoot = fs.realpathSync.native(slot);
      const entry = fs.existsSync(cli.selected) ? cli.selected : cli.legacy;
      if (
        !(await isManagedReleaseLauncher(cli.releaseLauncher, params.env)) ||
        (await readInstallOwner(selectedRoot))?.owner !== "macos-app" ||
        fs.realpathSync.native(entry) !==
          fs.realpathSync.native(path.join(selectedRoot, "openclaw.mjs"))
      ) {
        return undefined;
      }
    } else if (
      fs.realpathSync.native(cli.packageRoot) !== root ||
      (text !== cli.script && !cli.previous.includes(text))
    ) {
      return undefined;
    }
    return path.dirname(launcher);
  } catch {
    return undefined;
  }
}

export async function resolveMacosAppServiceEnv(
  env: GatewayServiceEnv,
  command: GatewayServiceCommandSnapshot,
  previousRuntime?: string,
): Promise<Record<string, string>> {
  const { resolveGatewayServicePackage } = await import("./service-layout.js");
  const { mergeGatewayServiceEnv } = await import("./service-env-merge.js");
  const { packageRootReal } = await resolveGatewayServicePackage(command);
  const effectiveEnv = mergeGatewayServiceEnv(env, command);
  const bin = await resolveMacosAppCliBinDir({ root: packageRootReal ?? null, env: effectiveEnv });
  const runtime = command.programArguments[0];
  if (!bin || !runtime) {
    return {};
  }
  const dirs = command.environment?.PATH?.split(":").filter(Boolean) ?? [];
  if (!dirs.length) {
    const defaults = getMinimalServicePathPartsFromEnv({ platform: "darwin", env: effectiveEnv });
    return { PATH: [...defaults, bin].join(":") };
  }
  const cwd = command.workingDirectory ?? "/";
  const absolute = dirs.map((dir) => (path.isAbsolute(dir) ? dir : `${cwd}/${dir}`));
  const updates: Record<string, string> = {};
  const saved = command.environment?.OPENCLAW_PATH_BOOTSTRAPPED;
  const bootstrap = resolveAppPathBootstrap(absolute, bin, runtime, previousRuntime, saved);
  if (bootstrap && bootstrap !== saved) {
    updates.OPENCLAW_PATH_BOOTSTRAPPED = bootstrap;
  }
  if (!dirs.includes(bin) && !hasNonRuntimeCli(absolute, runtime, bootstrap)) {
    updates.PATH = [...dirs, bin].join(":");
  }
  return updates;
}
