import fs from "node:fs/promises";
import path from "node:path";
import { resolveConfigPath, resolveStateDir } from "../config/paths.js";
import { resolveGitReleaseEntrypointForForwardingTree } from "../infra/git-release-paths.js";
import { parseTcpPortFromArgs } from "../infra/tcp-port.js";
import { mergeGatewayServiceEnv } from "./service-env-merge.js";
import {
  gatewayServiceCommandMatchesRoot,
  resolveServiceEntrypointIndex,
} from "./service-layout.js";
import { fingerprintGatewayServiceDefinition } from "./service-rebind.js";
import { readSystemdServiceExecStart, resolveSystemdUnitPath } from "./systemd-service-files.js";
import { captureSystemdServiceIdentity } from "./systemd-service-identity.js";

export async function inspectSystemdLauncherDropIn(
  root: string,
  env: NodeJS.ProcessEnv,
  options?: { followingRelease?: boolean },
) {
  const unit = resolveSystemdUnitPath(env);
  const command = await readSystemdServiceExecStart(env, {
    requireEffective: true,
    requireHostLauncher: true,
  });
  if (
    command?.sourcePath !== unit ||
    command.reloadPending ||
    command.foreignServiceAccount ||
    command.managedOverrides?.launcher !== "command" ||
    (await gatewayServiceCommandMatchesRoot(root, command)) !== true
  ) {
    return undefined;
  }
  const serviceEnv = mergeGatewayServiceEnv(env, command);
  if (
    resolveConfigPath(serviceEnv) !== resolveConfigPath(env) ||
    resolveStateDir(serviceEnv) !== resolveStateDir(env)
  ) {
    return undefined;
  }
  const args = command.programArguments;
  const entry = resolveServiceEntrypointIndex(args);
  const port = parseTcpPortFromArgs(args);
  if (
    !port ||
    entry !== 1 ||
    !path.isAbsolute(args[0] ?? "") ||
    path.basename(args[0] ?? "") !== "node"
  ) {
    return undefined;
  }
  const entrypoint = await fs.realpath(args[entry]!);
  const packageRoot = await fs.realpath(root);
  const direct =
    entrypoint === path.join(packageRoot, "dist", "index.js") ||
    entrypoint === path.join(packageRoot, "openclaw.mjs");
  if (direct) {
    if (
      !(
        await fs.stat(path.join(packageRoot, "release-launcher-forward.mjs")).catch(() => null)
      )?.isFile()
    ) {
      return undefined;
    }
  } else {
    const forwarded =
      options?.followingRelease && resolveGitReleaseEntrypointForForwardingTree(entrypoint);
    if (
      !forwarded ||
      (await fs.realpath(forwarded)) !== path.join(packageRoot, "dist", "index.js")
    ) {
      return undefined;
    }
  }
  return {
    node: args[0]!,
    port,
    identity: await captureSystemdServiceIdentity({
      env,
      target: { scope: "user", unitName: path.basename(unit), unitPath: unit },
      managerUid: process.getuid?.(),
    }),
    fingerprint: await fingerprintGatewayServiceDefinition(command),
  };
}

export type SystemdLauncherDropIn = NonNullable<
  Awaited<ReturnType<typeof inspectSystemdLauncherDropIn>>
>;
