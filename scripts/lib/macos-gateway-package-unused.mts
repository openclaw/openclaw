// The Git installer may remove the previous npm tree only after saved and registered
// Gateway commands have moved away from it, including other profiles.
import { realpath } from "node:fs/promises";
import path from "node:path";
import { resolveLaunchAgentLabel } from "../../src/daemon/launchd-label.ts";
import { readLaunchAgentProgramArgumentsFromFile } from "../../src/daemon/launchd-plist.ts";
import {
  resolveLaunchAgentEnvironmentReadOptions,
  resolveLaunchAgentPlistPath,
} from "../../src/daemon/launchd-service-files.ts";
import {
  discoverManagedGatewayBindings,
  readManagedGatewayBindingState,
} from "../../src/daemon/managed-gateway-bindings.ts";
import { gatewayServiceCommandOverlapsPhysicalInstallation } from "../../src/daemon/service-layout.ts";
import { isPathInside } from "../../src/infra/path-guards.ts";

async function packageIsUnused(root: string) {
  const physicalRoot = await realpath(root);
  const bindings = await discoverManagedGatewayBindings(process.env, {
    includeInvoking: true,
    requireComplete: true,
  });
  for (const binding of bindings) {
    const { env } = binding;
    const live = await readManagedGatewayBindingState(binding);
    if (
      live.loadState.status === "unknown" ||
      (live.loadState.status === "loaded" && !live.command)
    ) {
      return false;
    }
    let savedExecutable: string | undefined;
    const saved = await readLaunchAgentProgramArgumentsFromFile(
      binding.launchAgentPlistPath ?? resolveLaunchAgentPlistPath(env),
      {
        ...resolveLaunchAgentEnvironmentReadOptions(env, resolveLaunchAgentLabel(env)),
        requireEffective: true,
        onEffectiveExecutable: (executable) => {
          savedExecutable = executable;
        },
      },
    );
    for (const [command, executable] of [
      [live.command, live.command?.programArguments[0]],
      [saved, savedExecutable],
    ] as const) {
      if (!command) {
        continue;
      }
      const paths = [executable, command.workingDirectory, ...command.programArguments];
      if (
        !executable ||
        !path.isAbsolute(executable) ||
        paths.some((p) => p && path.isAbsolute(p) && isPathInside(root, p)) ||
        isPathInside(physicalRoot, await realpath(executable)) ||
        (await gatewayServiceCommandOverlapsPhysicalInstallation(root, command)) !== false
      ) {
        return false;
      }
    }
  }
  return true;
}

const root = process.argv[2];
process.exitCode =
  process.platform === "darwin" && root && path.isAbsolute(root) && (await packageIsUnused(root))
    ? 0
    : 1;
