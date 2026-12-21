import fs from "node:fs/promises";
import path from "node:path";
import { parseInvocation, selectManagedNodeRuntime } from "../../node-host-launcher.mjs";
import { resolveNodeService } from "../daemon/node-service.js";
import { isNodeRuntime } from "../daemon/runtime-binary.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import { resolveServiceManagerEnv } from "../daemon/service-process-env.js";
import { hasGatewayServiceLauncherOverride } from "../daemon/service-types.js";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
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
  const command = await resolveNodeService().readCommand(env, {
    requireEffective: true,
    inspectStateIdentity: true,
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
    !path.isAbsolute(node) ||
    !isNodeRuntime(node) ||
    !path.isAbsolute(entry) ||
    (cwd !== undefined && !path.isAbsolute(cwd)) ||
    (await fs.realpath(entry)) !== (await fs.realpath(path.join(root, "openclaw.mjs")))
  ) {
    return undefined;
  }
  const stateDir = withUserPathBaseDirectory(cwd && (await fs.realpath(cwd)), () => {
    const serviceEnv = mergeGatewayServiceEnv(resolveServiceManagerEnv(env), command);
    const stateBase = serviceEnv.OPENCLAW_STATE_DIR ?? serviceEnv.OPENCLAW_HOME ?? serviceEnv.HOME;
    if (
      serviceEnv.OPENCLAW_WRAPPER?.trim() ||
      serviceEnv.NODE_OPTIONS?.trim() ||
      (!cwd && !path.isAbsolute(stateBase?.trim() ?? "")) ||
      !parseInvocation(argv.slice(2), serviceEnv)
    ) {
      return null;
    }
    return resolveNodeHostLauncherStateDir(argv, mergeProcessEnv([serviceEnv]));
  });
  if (!stateDir) {
    return undefined;
  }
  const managed = selectManagedNodeRuntime(
    path.join(stateDir, "node-runtime"),
    version,
    compareOpenClawReleaseVersions,
  );
  return { version: managed?.manifest.version ?? version, managed: Boolean(managed) };
}
