/** Bind discovered native service selectors without granting lifecycle authority. */
import path from "node:path";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { resolveGatewayProfileSuffix } from "./constants.js";
import { listManagedOpenClawGatewayServices } from "./inspect.js";
import type { LoadedLaunchAgentState } from "./launchd-runtime.js";
import { assertTaskInspectionDeadline } from "./schtasks-inspection-deadline.js";
import { inspectWindowsInvokingTaskDefinition, resolveTaskName } from "./schtasks-layout.js";
import type {
  GatewayService,
  GatewayServiceEnv,
  SystemdServiceReadTarget,
} from "./service-types.js";
import { resolveSystemdTemplateInstanceName } from "./systemd-scope.js";
import { resolveSystemdServiceName } from "./systemd-service-files.js";

export type ManagedGatewayBinding = {
  readonly env: GatewayServiceEnv;
  readonly scope?: "user" | "system";
  readonly systemdReadTarget?: SystemdServiceReadTarget;
  readonly windowsStartupEntry?: string;
  readonly launchAgentPlistPath?: string;
};

/** Inspect the exact discovered owner; Startup definitions must never borrow Task state. */
export async function readManagedGatewayBindingState(
  binding: ManagedGatewayBinding,
  options: { timeoutMs?: number; verifyWindowsInvokingAbsence?: boolean } = {},
): Promise<LoadedLaunchAgentState> {
  if (process.platform === "darwin") {
    const { readLoadedLaunchAgentState } = await import("./launchd-runtime.js");
    return readLoadedLaunchAgentState(binding.env, {
      ...options,
      plistPath: binding.launchAgentPlistPath,
    });
  }
  const { readGatewayServiceState, resolveGatewayService } = await import("./service.js");
  let timeoutMs = options.timeoutMs;
  let readObservedWindowsCommand: GatewayService["readCommand"] | undefined;
  const verifyInvoking =
    options.verifyWindowsInvokingAbsence &&
    process.platform === "win32" &&
    !binding.scope &&
    !binding.windowsStartupEntry;
  if (binding.windowsStartupEntry || verifyInvoking) {
    const { WINDOWS_POWERSHELL_COLD_SPAWN_TIMEOUT_MS } =
      await import("../infra/windows-powershell-spawn.js");
    timeoutMs = Math.min(
      timeoutMs ?? WINDOWS_POWERSHELL_COLD_SPAWN_TIMEOUT_MS,
      WINDOWS_POWERSHELL_COLD_SPAWN_TIMEOUT_MS,
    );
  }
  if (verifyInvoking && timeoutMs !== undefined) {
    const started = performance.now();
    const deadline = started + timeoutMs;
    const { env } = binding;
    const observed = await inspectWindowsInvokingTaskDefinition(env, deadline);
    assertTaskInspectionDeadline(deadline);
    if (observed.absent) {
      const { readActiveGatewayLockIdentity } = await import("../infra/gateway-lock.js");
      assertTaskInspectionDeadline(deadline);
      const remaining = Math.ceil(deadline - performance.now());
      const owner = await readActiveGatewayLockIdentity({
        env,
        includeEmbedded: true,
        requireInspection: true,
        timeoutMs: remaining,
        signal: AbortSignal.timeout(remaining),
      });
      assertTaskInspectionDeadline(deadline);
      if (owner) {
        throw new Error("Windows Gateway owner is active without a service definition.");
      }
      return {
        installed: false,
        running: false,
        env,
        command: null,
        loadState: { status: "not-loaded" },
        runtime: { status: "stopped", missingUnit: true },
      };
    }
    readObservedWindowsCommand = observed.readObservedCommand;
    // The finite proof budget brackets the named definition. Installed load and
    // runtime reads retain their native budgets unless the caller bounded the whole read.
    timeoutMs =
      options.timeoutMs === undefined ? undefined : started + options.timeoutMs - performance.now();
  }
  const state = await readGatewayServiceState(resolveGatewayService(), {
    env: binding.env,
    requireEffective: true,
    requireLoadedCommand: true,
    ...(readObservedWindowsCommand ? { readObservedWindowsCommand } : {}),
    ...(binding.systemdReadTarget ? { systemdReadTarget: binding.systemdReadTarget } : {}),
    ...(binding.windowsStartupEntry ? { windowsStartupEntry: binding.windowsStartupEntry } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  if (verifyInvoking && !state.command) {
    throw new Error(
      "Windows Gateway definition was observed but its command could not be verified.",
    );
  }
  return state;
}

function bindingSelectorKey(binding: ManagedGatewayBinding): string {
  return [
    resolveGatewayProfileSuffix(binding.env.OPENCLAW_PROFILE),
    binding.scope ?? binding.systemdReadTarget?.scope ?? "",
    binding.systemdReadTarget?.unitPath ?? "",
    binding.launchAgentPlistPath ?? "",
    binding.windowsStartupEntry
      ? path.win32.normalize(binding.windowsStartupEntry).toLowerCase()
      : "",
    binding.env.OPENCLAW_SYSTEMD_UNIT ?? "",
    binding.env.OPENCLAW_LAUNCHD_LABEL ?? "",
    binding.env.OPENCLAW_WINDOWS_TASK_NAME ?? "",
  ].join("\0");
}

function hostBindingEnv(
  env: Record<string, string | undefined>,
  extras: GatewayServiceEnv,
): GatewayServiceEnv {
  const host: GatewayServiceEnv = {
    ...(env.HOME !== undefined ? { HOME: env.HOME } : {}),
    ...(env.USERPROFILE !== undefined ? { USERPROFILE: env.USERPROFILE } : {}),
  };
  for (const key of [
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
    "USER",
    "LOGNAME",
    "SUDO_USER",
  ]) {
    if (Object.hasOwn(env, key)) {
      host[key] = env[key];
    }
  }
  return { ...host, ...extras };
}

function profileEnvFields(profile: string): GatewayServiceEnv {
  return profile === "default" ? {} : { OPENCLAW_PROFILE: profile };
}

/**
 * Enumerate installed managed Gateway selectors for runtime mutation checks.
 */
export async function discoverManagedGatewayBindings(
  env: Record<string, string | undefined>,
  options: { requireComplete?: boolean; includeInvoking?: boolean } = {},
): Promise<ManagedGatewayBinding[]> {
  const results: ManagedGatewayBinding[] = [];
  const seen = new Set<string>();
  const push = (binding: ManagedGatewayBinding) => {
    const key = bindingSelectorKey(binding);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    results.push(binding);
  };

  if (options.includeInvoking) {
    const { hasSystemdManager } = await import("./systemd-loaded-unit-inventory.js");
    // A container without either manager has no invoking native owner to inspect.
    // Installed definitions are still inventoried below; failed manager reads stay unknown.
    if (
      process.platform !== "linux" ||
      (await hasSystemdManager("user", env)) ||
      (await hasSystemdManager("system", env))
    ) {
      push({ env });
    }
  }
  try {
    const { services, errors } = await listManagedOpenClawGatewayServices(env, {
      verifyRegistrations: options.requireComplete === true,
    });
    if (options.requireComplete && errors.length > 0) {
      throw new Error("Managed Gateway inventory could not be completely inspected.");
    }
    // Best-effort callers retain known bindings; automatic writers require complete discovery.
    for (const svc of services) {
      if (svc.platform === "linux") {
        const unitName = resolveSystemdTemplateInstanceName(svc.label, {
          OPENCLAW_SYSTEMD_UNIT: svc.label,
        });
        push({
          scope: svc.scope,
          ...(svc.sourcePath
            ? { systemdReadTarget: { scope: svc.scope, unitName, unitPath: svc.sourcePath } }
            : {}),
          env: hostBindingEnv(env, { OPENCLAW_SYSTEMD_UNIT: unitName }),
        });
        continue;
      }
      if (svc.platform === "darwin") {
        push({
          scope: svc.scope,
          ...(svc.sourcePath ? { launchAgentPlistPath: svc.sourcePath } : {}),
          env: hostBindingEnv(env, { OPENCLAW_LAUNCHD_LABEL: svc.label }),
        });
        continue;
      }
      if (svc.windowsProfile === undefined) {
        continue;
      }
      if (svc.windowsStartupEntry !== undefined) {
        push({
          scope: "user",
          windowsStartupEntry: svc.windowsStartupEntry,
          env: hostBindingEnv(env, profileEnvFields(svc.windowsProfile)),
        });
        continue;
      }
      push({
        scope: "system",
        env: hostBindingEnv(env, {
          ...profileEnvFields(svc.windowsProfile),
          OPENCLAW_WINDOWS_TASK_NAME: svc.label.replace(/^\\+/, "").trim() || svc.label,
        }),
      });
    }
  } catch (error) {
    if (options.requireComplete || hasCommandProcessCleanupError(error)) {
      throw error;
    }
  }

  return results;
}

/** Name an observed owner; these diagnostics confer no control authority. */
export function describeManagedGatewayBinding(
  binding: ManagedGatewayBinding,
  state: LoadedLaunchAgentState,
): string {
  if (state.launchAgent) {
    return `launchd job ${JSON.stringify(state.launchAgent.target)} loaded from ${JSON.stringify(state.launchAgent.sourcePath)}`;
  }
  if (binding.windowsStartupEntry) {
    return `Startup entry ${JSON.stringify(binding.windowsStartupEntry)}`;
  }
  if (process.platform === "win32") {
    return `Scheduled Task ${JSON.stringify(resolveTaskName(binding.env))}`;
  }
  const target = binding.systemdReadTarget;
  const unit =
    state.runtime?.systemd?.unit ??
    target?.unitName ??
    `${resolveSystemdServiceName(binding.env)}.service`;
  return `systemd ${state.runtime?.systemd?.scope ?? target?.scope ?? "user"} unit ${JSON.stringify(unit)}`;
}
