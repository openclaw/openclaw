import fs from "node:fs/promises";
import path from "node:path";
import { getSystemErrorName } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { listManagedOpenClawGatewayServices } from "../../src/daemon/inspect.ts";
import type { LoadedLaunchAgentState } from "../../src/daemon/launchd-runtime.ts";
import type { ManagedGatewayBinding } from "../../src/daemon/managed-gateway-bindings.ts";
import type { GatewayServiceState } from "../../src/daemon/service-types.ts";
import { hasErrnoCode } from "../../src/infra/errno.ts";
import { hasCommandProcessCleanupError } from "../../src/process/exec-result.ts";

type LiveGatewayDistFenceResult = { refuse: true; message: string } | { refuse: false };
function formatRefuseMessage(params: {
  owners: readonly string[];
  showUpdateHint: boolean;
  entrypoint?: string;
  unit?: string;
}): string {
  const owners = [...new Set(params.owners)].join(", ");
  const entry = params.entrypoint ? ` (${params.entrypoint})` : "";
  const unit = params.unit ? ` unit ${params.unit}` : "";
  return (
    `[openclaw] Refusing to rebuild artifacts while a managed Gateway (${owners}) is still using overlapping build outputs${unit}${entry}. ` +
    "From an external terminal, stop every listed Gateway through its original native service or Startup owner, " +
    "run `pnpm build` in this checkout, then after a successful build start those same services." +
    (params.showUpdateHint
      ? " `openclaw update` can apply an available update; an already-current result does not rebuild stale dist."
      : "")
  );
}

async function tryRealpath(value: string): Promise<string> {
  const resolved = path.resolve(value);
  try {
    return await fs.realpath(resolved);
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
    const entry = await fs.lstat(resolved).catch((failure: unknown) => {
      if (!hasErrnoCode(failure, "ENOENT")) {
        throw failure;
      }
      return null;
    });
    const parent = path.dirname(resolved);
    if (entry || parent === resolved) {
      throw error;
    }
    return path.join(await tryRealpath(parent), path.basename(resolved));
  }
}

async function loadFenceRuntime() {
  try {
    const [layout, bindings, pathGuards, serviceRuntime] = await Promise.all([
      import("../../src/daemon/service-layout.ts"),
      import("../../src/daemon/managed-gateway-bindings.ts"),
      import("../../src/infra/path-guards.ts"),
      import("../../src/daemon/service-runtime.ts"),
    ]);
    return {
      summarizeGatewayServiceLayout: layout.summarizeGatewayServiceLayout,
      resolveServiceEntrypoint: layout.resolveServiceEntrypoint,
      readManagedGatewayBindingState: bindings.readManagedGatewayBindingState,
      describeManagedGatewayBinding: bindings.describeManagedGatewayBinding,
      isPathInside: pathGuards.isPathInside,
      isGatewayServiceStateLive: serviceRuntime.isGatewayServiceStateLive,
    };
  } catch {
    return null;
  }
}

async function samePathIdentity(
  left: string,
  right: string,
  statCache: Map<string, Promise<Awaited<ReturnType<typeof fs.stat>> | null>>,
): Promise<boolean> {
  if (left === right) {
    return true;
  }
  const stat = (file: string) => {
    let pending = statCache.get(file);
    if (!pending) {
      pending = fs.stat(file).catch((error: unknown) => {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
        return null;
      });
      statCache.set(file, pending);
    }
    return pending;
  };
  const [leftStat, rightStat] = await Promise.all([left, right].map(stat));
  return Boolean(
    leftStat && rightStat && leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino,
  );
}

export async function gatewayServiceCommandOverlapsPhysicalCheckout(
  checkoutRoot: string,
  command: GatewayServiceState["command"],
  options: { requireVerified?: boolean; outputPaths?: readonly string[] } = {},
): Promise<boolean | null> {
  const runtime = await loadFenceRuntime();
  if (!runtime) {
    return null;
  }
  const layout = await runtime.summarizeGatewayServiceLayout(command);
  const servingRoot = layout?.packageRootReal ?? layout?.packageRoot;
  const servingEntry = layout?.entrypointReal ?? layout?.entrypoint;
  if (
    !servingRoot ||
    !servingEntry ||
    (!path.isAbsolute(servingEntry) && !path.win32.isAbsolute(servingEntry))
  ) {
    return null;
  }

  const servingEntryReal = await tryRealpath(servingEntry);
  const outputPaths = options.outputPaths ?? ["dist"];
  const servingOutputs = await Promise.all(
    outputPaths.map((output) => tryRealpath(path.join(servingRoot, output))),
  );
  const statCache = new Map<string, Promise<Awaited<ReturnType<typeof fs.stat>> | null>>();
  if (
    !servingOutputs.some((output) => runtime.isPathInside(output, servingEntryReal)) &&
    servingEntryReal !== path.join(servingRoot, "openclaw.mjs")
  ) {
    return false;
  }
  for (const output of outputPaths) {
    const checkoutOutput = await tryRealpath(path.join(checkoutRoot, output));
    if (!options.requireVerified) {
      const existing = await fs.stat(checkoutOutput).catch(() => null);
      if (!existing?.isDirectory()) {
        continue;
      }
    }
    if (runtime.isPathInside(checkoutOutput, servingEntryReal)) {
      return true;
    }
    for (const servingOutput of servingOutputs) {
      if (
        runtime.isPathInside(checkoutOutput, servingOutput) ||
        runtime.isPathInside(servingOutput, checkoutOutput) ||
        (await samePathIdentity(checkoutOutput, servingOutput, statCache))
      ) {
        return true;
      }
    }
  }
  return false;
}

async function resolveFenceBindings(
  env: NodeJS.ProcessEnv,
  requireComplete?: boolean,
  observeInventory?: (
    inventory: Awaited<ReturnType<typeof listManagedOpenClawGatewayServices>>,
  ) => void,
  observeFailure?: (stage: string, error: unknown) => void,
): Promise<readonly ManagedGatewayBinding[] | null> {
  let stage = "import-discovery";
  try {
    const inspect = await import("../../src/daemon/managed-gateway-bindings.ts");
    stage = "discover-bindings";
    return await inspect.discoverManagedGatewayBindings(env, {
      requireComplete,
      includeInvoking: true,
      observeInventory,
      observeWindowsFailure: observeFailure,
    });
  } catch (error) {
    observeFailure?.(stage, error);
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    return null;
  }
}

export async function resolveLiveManagedGatewayDistFence(
  checkoutRoot: string,
  options: {
    env?: NodeJS.ProcessEnv;
    requireVerified?: boolean;
    outputPaths?: readonly string[];
  } = {},
): Promise<LiveGatewayDistFenceResult> {
  const env = options.env ?? process.env;
  // Qualification-only counters observe this exact complete inventory and binding pass.
  // Dynamic service names, paths, commands and provider error messages never enter the receipt.
  const measuring = process.platform === "win32" && options.requireVerified;
  const started = performance.now();
  const counts = new Map<string, number>();
  const count = (key: string, n = 1) => {
    if (measuring) {
      counts.set(key, (counts.get(key) ?? 0) + n);
    }
  };
  const observeFailure = (phase: string, error: unknown) => {
    count(phase + "-exception");
    const code = [
      "EACCES",
      "EPERM",
      "ENOENT",
      "ETIMEDOUT",
      "MODULE_NOT_FOUND",
      "ERR_MODULE_NOT_FOUND",
    ].find((value) => hasErrnoCode(error, value));
    count("exception-" + (code ?? "other"));
    const diagnostic = error instanceof Error ? asOptionalRecord(error.cause) : undefined;
    switch (diagnostic?.kind) {
      case "timeout":
      case "invalid-response":
        count(phase + "-" + diagnostic.kind);
        break;
      case "spawn": {
        const errno = diagnostic.errno;
        const bufferLimit =
          typeof errno === "number" &&
          Number.isSafeInteger(errno) &&
          errno < 0 &&
          getSystemErrorName(errno) === "ENOBUFS";
        count(phase + (bufferLimit ? "-output-limit" : "-spawn"));
        break;
      }
      case "native":
        count(phase + "-native-exit");
        if (diagnostic.hresult === -2147024891) {
          count(phase + "-access-denied");
        } else if (diagnostic.hresult === -2147023174) {
          count(phase + "-rpc-unavailable");
        }
        break;
    }
  };
  const messages = new Map([
    ["Windows Startup folder could not be located.", "startup-location"],
    ["Windows Startup folder could not be inspected.", "startup-list"],
    ["Selected Gateway service could not be inspected.", "startup-selected"],
    ["Startup inventory deadline expired.", "startup-deadline"],
    ["Startup launcher could not be inspected.", "startup-launcher"],
    [
      "Scheduled Task inventory deadline expired; some services could not be inspected.",
      "task-deadline",
    ],
    ["Scheduled tasks could not be queried.", "task-list"],
    ["Scheduled Task identity could not be inspected.", "task-identity"],
    ["Scheduled Task action could not be inspected.", "task-action"],
    ["Multiple Scheduled Task actions could not be inspected as one Gateway.", "task-actions"],
    ["Scheduled Task launcher could not be inspected.", "task-launcher"],
    [
      "Gateway recovery launcher path is unresolved, so it was not classified as missing.",
      "recovery-location",
    ],
    ["Gateway recovery launcher could not be inspected.", "recovery-launcher"],
    ["Scheduled Task profile could not be inspected.", "task-profile"],
  ]);
  const unknown = {
    refuse: true,
    message:
      "[openclaw] Cannot verify that test preparation is separate from managed Gateway artifacts. Use the existing isolated test runner; no checkout artifacts were rebuilt.",
  } as const;
  const bindings = await resolveFenceBindings(
    env,
    options.requireVerified,
    measuring
      ? ({ services, errors }) => {
          count("managed-services", services.length);
          count("inventory-errors", errors.length);
          for (const error of errors) {
            count("inventory-" + (messages.get(error.message) ?? "other"));
          }
        }
      : undefined,
    measuring ? observeFailure : undefined,
  );
  const inventoryMs = Math.round(performance.now() - started);
  const refusal = (stage: "discovery" | "bindings") => {
    if (measuring) {
      console.error(
        "[windows-gateway-fence]",
        JSON.stringify({
          stage,
          inventoryMs,
          elapsedMs: Math.round(performance.now() - started),
          counts: Object.fromEntries(counts),
        }),
      );
    }
    return unknown;
  };
  if (!bindings) {
    return options.requireVerified ? refusal("discovery") : { refuse: false };
  }
  count("bindings", bindings.length);

  const root = path.resolve(checkoutRoot);
  const holds: Array<{
    owner: string;
    binding: ManagedGatewayBinding;
    state: LoadedLaunchAgentState;
  }> = [];
  let unverified = false;
  for (const binding of bindings) {
    count(
      binding.windowsStartupEntry
        ? "scope-startup"
        : binding.scope === "system"
          ? "scope-system"
          : "scope-invoking",
    );
    let phase = "runtime-load";
    try {
      const runtime = await loadFenceRuntime();
      if (!runtime) {
        count("runtime-unavailable");
        unverified = true;
        continue;
      }
      if (options.requireVerified && process.platform === "linux") {
        const { readSystemdServiceCommandLocation } =
          await import("../../src/daemon/systemd-service-files.ts");
        const location = await readSystemdServiceCommandLocation(
          binding.env,
          binding.systemdReadTarget,
        ).catch((error: unknown) => {
          if (hasCommandProcessCleanupError(error)) {
            throw error;
          }
          return undefined;
        });
        if (
          location?.kind === "not-loaded" ||
          (location?.kind === "command" &&
            (await gatewayServiceCommandOverlapsPhysicalCheckout(
              root,
              location.command,
              options,
            )) === false)
        ) {
          continue;
        }
      }
      phase = "read-state";
      const state = await runtime.readManagedGatewayBindingState(binding, {
        verifyWindowsInvokingAbsence: options.requireVerified && binding.env === env,
      });
      phase = "resolve-output";
      const matches = await gatewayServiceCommandOverlapsPhysicalCheckout(
        root,
        state.command,
        options,
      );
      if (matches === false) {
        continue;
      }
      if (matches === null) {
        count(state.command ? "layout-unresolved" : "no-command");
        count(state.installed ? "installed" : "not-installed");
        count(
          state.loadState.status === "loaded"
            ? "loaded"
            : state.loadState.status === "not-loaded"
              ? "not-loaded"
              : "load-unknown",
        );
        count(
          state.runtime?.status === "stopped"
            ? "stopped"
            : state.runtime?.status === "running"
              ? "running"
              : "runtime-unknown",
        );
        const reason =
          state.runtime?.inspectionReason ??
          (state.loadState.status === "unknown" ? state.loadState.inspectionReason : undefined);
        if (reason) {
          const known = [
            "service-membership-unverified",
            "service-ancestry-unverified",
            "service-manager-unavailable",
            "service-manager-access-denied",
            "windows-task-inspection-failed",
          ].includes(reason);
          count("reason-" + (known ? reason : "other"));
        }
        unverified ||= Boolean(
          state.command ||
          state.installed ||
          state.loadState.status !== "not-loaded" ||
          state.runtime?.status !== "stopped" ||
          runtime.isGatewayServiceStateLive(state),
        );
        continue;
      }
      const occupiedWindowsTask =
        process.platform === "win32" &&
        !binding.windowsStartupEntry &&
        (state.runtime?.state === "Running" || state.runtime?.state === "Queued");
      if (!runtime.isGatewayServiceStateLive(state) && !occupiedWindowsTask) {
        count("matched-inactive");
        unverified ||= state.runtime?.status !== "stopped" || state.loadState.status === "unknown";
        continue;
      }
      holds.push({ owner: runtime.describeManagedGatewayBinding(binding, state), binding, state });
    } catch (error) {
      observeFailure(phase, error);
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      unverified = true;
    }
  }
  if (holds.length === 0) {
    return options.requireVerified && unverified ? refusal("bindings") : { refuse: false };
  }

  const runtime = await loadFenceRuntime();
  let entrypoint: string | undefined;
  let unit: string | undefined;
  for (const hold of holds) {
    if (!entrypoint && hold.state.command && runtime) {
      entrypoint = runtime.resolveServiceEntrypoint(hold.state.command);
    }
    if (!unit && hold.state.runtime?.systemd?.unit) {
      unit = hold.state.runtime.systemd.unit;
    }
  }

  return {
    refuse: true,
    message: formatRefuseMessage({
      owners: holds.map((hold) => hold.owner),
      showUpdateHint: !holds.some(
        (hold) => hold.binding.windowsStartupEntry || hold.state.launchAgent,
      ),
      ...(entrypoint ? { entrypoint } : {}),
      ...(unit ? { unit } : {}),
    }),
  };
}
