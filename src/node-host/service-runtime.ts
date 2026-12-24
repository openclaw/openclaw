import fs from "node:fs/promises";
import path from "node:path";
import { parseInvocation, selectManagedNodeRuntime } from "../../node-host-launcher.mjs";
import { resolveNodeService } from "../daemon/node-service.js";
import { isNodeRuntime } from "../daemon/runtime-binary.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import { resolveServiceManagerEnv } from "../daemon/service-process-env.js";
import { hasGatewayServiceLauncherOverride } from "../daemon/service-types.js";
import { mergeProcessEnv } from "../infra/process-env.js";
import {
  compareOpenClawReleaseVersions,
  resolveNodeHostLauncherStateDir,
} from "./launcher-bootstrap.js";

export async function readNodeServiceRuntime(
  root: string,
  env: NodeJS.ProcessEnv,
  version: string,
) {
  let executable: string | undefined;
  const command = await resolveNodeService().readCommand(env, {
    requireEffective: true,
    inspectStateIdentity: true,
    onEffectiveExecutable: (value) => {
      executable = value;
    },
  });
  if (
    !command ||
    command.stateIdentityUnverified ||
    command.foreignServiceAccount !== undefined ||
    command.reloadPending ||
    hasGatewayServiceLauncherOverride(command)
  ) {
    return undefined;
  }
  const { programArguments: argv, workingDirectory: cwd } = command;
  const [node = "", entry = ""] = argv;
  if (
    executable !== node ||
    !path.isAbsolute(node) ||
    !isNodeRuntime(node) ||
    !path.isAbsolute(entry) ||
    (cwd !== undefined && !path.isAbsolute(cwd)) ||
    (await fs.realpath(entry)) !== (await fs.realpath(path.join(root, "openclaw.mjs")))
  ) {
    return undefined;
  }
  const serviceEnv = mergeGatewayServiceEnv(resolveServiceManagerEnv(env), command);
  if (
    serviceEnv.OPENCLAW_WRAPPER?.trim() ||
    serviceEnv.NODE_OPTIONS?.trim() ||
    !parseInvocation(argv.slice(2), serviceEnv)
  ) {
    return undefined;
  }
  const stateDir = resolveNodeHostLauncherStateDir(argv, mergeProcessEnv([serviceEnv]), {
    workingDirectory: cwd && (await fs.realpath(cwd)),
  });
  if (!stateDir) {
    return undefined;
  }
  const directory = path.join(stateDir, "node-runtime");
  const managed = selectManagedNodeRuntime(directory, version, compareOpenClawReleaseVersions);
  return { directory, selected: managed?.manifest };
}
