// The Git installer may remove the previous npm tree only after saved and registered
// Gateway commands have moved away from it, including other profiles.
import { access, realpath } from "node:fs/promises";
import path from "node:path";
import { isPotentialGatewayServiceName } from "../../src/daemon/inspect-files.ts";
import { hasGatewaySubcommandArg } from "../../src/daemon/inspect-markers.ts";
import { parseLaunchctlJob } from "../../src/daemon/launchctl-job.ts";
import { resolveLaunchAgentLabel } from "../../src/daemon/launchd-label.ts";
import { readLaunchAgentProgramArgumentsFromFile } from "../../src/daemon/launchd-plist.ts";
import { resolveLaunchAgentGuiDomain } from "../../src/daemon/launchd-runtime.ts";
import {
  resolveLaunchAgentEnvironmentReadOptions,
  resolveLaunchAgentPlistPath,
} from "../../src/daemon/launchd-service-files.ts";
import {
  discoverManagedGatewayBindings,
  readManagedGatewayBindingState,
} from "../../src/daemon/managed-gateway-bindings.ts";
import { resolveDaemonHomeDir } from "../../src/daemon/paths.ts";
import { gatewayServiceCommandOverlapsPhysicalInstallation } from "../../src/daemon/service-layout.ts";
import { resolveServiceManagerEnv } from "../../src/daemon/service-process-env.ts";
import { isPathInside } from "../../src/infra/path-guards.ts";
import { runCommandBuffered } from "../../src/process/exec.ts";

async function packageIsUnused(root: string) {
  const physicalRoot = await realpath(root);
  // Other accounts can have saved LaunchAgents outside this user's inventory.
  if (!isPathInside(await realpath(resolveDaemonHomeDir(process.env)), physicalRoot)) {
    return false;
  }
  const bindings = await discoverManagedGatewayBindings(process.env, {
    includeInvoking: true,
    requireComplete: true,
  });
  const inspected = new Set<string>();
  for (const binding of bindings) {
    const { env } = binding;
    const live = await readManagedGatewayBindingState(binding);
    if (live.launchAgent) {
      inspected.add(live.launchAgent.target);
    }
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
        paths.some((p) => p && path.isAbsolute(p) && isPathInside(root, p)) ||
        (await gatewayServiceCommandOverlapsPhysicalInstallation(root, command)) !== false
      ) {
        return false;
      }
      for (const required of [executable, command.workingDirectory]) {
        if (
          required &&
          (!path.isAbsolute(required) || isPathInside(physicalRoot, await realpath(required)))
        ) {
          return false;
        }
      }
    }
  }
  // Read registered commands as well as labels: an operator-named job can outlive its plist.
  const dump = await runCommandBuffered(["launchctl", "dumpstate"], {
    baseEnv: resolveServiceManagerEnv(),
    timeoutMs: 5000,
    maxOutputBytes: 32 * 1024 * 1024,
    discardOutput: { stderr: true },
  });
  if (dump.termination !== "exit" || dump.code !== 0) {
    return false;
  }
  const records = new Map<string, string>();
  for (const match of dump.stdout
    .toString("utf8")
    .matchAll(/^((?:system|gui\/\d+)(?:\/[^\n]+)?) = \{\n[\s\S]*?^\}$/gm)) {
    records.set(match[1]!, match[0]);
  }
  const registrationDirs = new Set([
    path.dirname(resolveLaunchAgentPlistPath(process.env)),
    "/Library/LaunchAgents",
    "/Library/LaunchDaemons",
  ]);
  for (const domain of [resolveLaunchAgentGuiDomain(), "system"]) {
    const services = records.get(domain)?.match(/^\tservices = \{\n((?:\t\t[^\n]*\n)*)\t\}$/m);
    if (!services) {
      return false;
    }
    for (const row of services[1]!.trim().split("\n").filter(Boolean)) {
      const label = row.trim().match(/^\S+\s+\S+\s+(.+)$/)?.[1];
      const target = `${domain}/${label}`;
      const job = records.get(target);
      if (!label || !job) {
        return false;
      }
      if (inspected.has(target)) {
        continue;
      }
      const native = parseLaunchctlJob(job, target);
      const program = native.fields.get("program");
      if (!program) {
        return false;
      }
      const argv = [program, ...(native.arguments?.slice(1) ?? [])];
      if (
        isPotentialGatewayServiceName(label, "darwin") ||
        hasGatewaySubcommandArg(argv) ||
        argv.includes("gateway") ||
        argv.some((arg) => /\b(?:openclaw|clawdbot)\b[^\n]*\bgateway\b/iu.test(arg)) ||
        job.includes("\n\t\tOPENCLAW_SERVICE_KIND => gateway\n") ||
        job.includes(root) ||
        job.includes(physicalRoot)
      ) {
        return false;
      }
      const source = native.fields.get("path");
      // A missing definition can hide the identity of a custom wrapper or CLI alias.
      if (
        source &&
        registrationDirs.has(path.dirname(source)) &&
        !(await access(source).then(
          () => true,
          () => false,
        ))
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
