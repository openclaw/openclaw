import type {
  SuggestedWorkerProfile,
  WorkerProfileSuggestionsDiscovery,
} from "openclaw/plugin-sdk/plugin-entry";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { findCrabboxBinary } from "./crabbox-binary.js";
import { findManagedCrabboxBinary } from "./crabbox-managed-binary.js";
import { runCrabboxProcess } from "./crabbox-process.js";
import { loadCrabboxProviderCatalogs } from "./crabbox-worker-machine-options.js";
import { CRABBOX_SANDBOX_TYPES } from "./crabbox-worker-machine-types.js";
import { loadCrabboxConfigShow } from "./crabbox-worker-preflight.js";
import {
  type CrabboxMachineShape,
  CRABBOX_OS_LABELS,
  listCrabboxMachineOptions,
  resolveCrabboxNodeRuntimeTarget,
} from "./crabbox-worker-profile.js";
import { CRABBOX_DOCTOR_TIMEOUT_MS } from "./crabbox-worker-timeouts.js";

const CATALOG_REUSE_MS = 60_000;
const NOT_READY_RECHECK_MS = 60_000;
const READY_RECHECK_MS = 5 * 60_000;
const STANDARD_CLASSES = ["tiny", "small", "standard", "fast", "large", "beast"];

type BackendSuggestion = {
  selectors: string[];
  suggestion: Omit<SuggestedWorkerProfile, "id" | "unavailableReason">;
};

type BackendCatalog = { binary: string; backends: BackendSuggestion[] };

function defaultMachineClass(options: readonly { id: string; os?: string }[], target: string) {
  const classes = options.filter((option) => option.os === target).map((option) => option.id);
  return STANDARD_CLASSES.find((candidate) => classes.includes(candidate)) ?? classes[0];
}

function suggestionSettings(provider: string, target: string, machineClass: string) {
  return {
    provider,
    target,
    ...(provider === "azure-sandbox" ? { type: machineClass } : { class: machineClass }),
    ttl: "4h",
    idleTimeout: "45m",
    warmImage: true,
  };
}

function suggestionProfile(settings: Record<string, unknown>) {
  return {
    provider: "crabbox",
    install: "bundle" as const,
    suspendAfter: "45m",
    readyWorkers: 0,
    settings,
  };
}

function doctorReadiness(stdout: string): string | undefined {
  const text = stdout.trim();
  const report: unknown = (() => {
    try {
      return JSON.parse(text);
    } catch {
      return JSON.parse(text.split("\n", 1)[0] ?? "");
    }
  })();
  if (!isRecord(report)) {
    throw new Error("Crabbox doctor returned invalid JSON");
  }
  if (report.ok === true) {
    return undefined;
  }
  const failed = (Array.isArray(report.checks) ? report.checks : []).find(
    (check) => isRecord(check) && check.status !== "ok",
  );
  const message =
    isRecord(failed) && typeof failed.message === "string"
      ? failed.message.replace(/^(?:[\w.-]+=\S+\s+)+/u, "").trim()
      : "";
  return (
    message ||
    "Crabbox reports this backend is not ready. Check it in Crabbox, then refresh in a minute."
  );
}

async function checkBackend(
  binary: string,
  provider: string,
  timeoutMs: number,
): Promise<string | undefined> {
  try {
    const result = await runCrabboxProcess([binary, "doctor", "--provider", provider, "--json"], {
      maxOutputBytes: 256 * 1024,
      killProcessTree: true,
      timeoutMs,
    });
    if (result.termination !== "exit") {
      return "Crabbox did not finish checking this backend. Refresh in a minute to try again.";
    }
    return doctorReadiness(result.stdout);
  } catch {
    return "Crabbox could not check this backend. Refresh in a minute to try again.";
  }
}

type ConfiguredProfiles = Parameters<WorkerProfileSuggestionsDiscovery>[0]["profiles"];

function coveredBackends(profiles: ConfiguredProfiles) {
  return new Set(
    Object.values(profiles).flatMap((profile) => {
      const backend =
        profile.provider.trim().toLowerCase() === "crabbox" && isRecord(profile.settings)
          ? normalizeOptionalString(profile.settings.provider)?.toLowerCase()
          : undefined;
      return backend ? [backend] : [];
    }),
  );
}

export function createCrabboxProfileSuggestionsDiscovery(dependencies: {
  warn: (message: string) => void;
}): WorkerProfileSuggestionsDiscovery {
  type CachedCatalog = {
    result: Promise<BackendCatalog | undefined>;
    loaded?: BackendCatalog;
    expiresAt?: number;
  };
  let cached: CachedCatalog | undefined;
  type Readiness = {
    result: Promise<string | undefined>;
    settled?: { reason: string | undefined };
    expiresAt?: number;
  };
  const readiness = new Map<string, Readiness>();

  const discover = async (): Promise<BackendCatalog | undefined> => {
    const binary =
      findCrabboxBinary({ pathEnv: process.env.PATH }) ??
      (await findManagedCrabboxBinary())?.binary;
    if (!binary) {
      return undefined;
    }
    const config = await loadCrabboxConfigShow({ binary });
    if (!isRecord(config)) {
      return undefined;
    }
    const coordinator = normalizeOptionalString(config.coordinator);
    if (coordinator && config.brokerAuth !== "configured" && config.brokerAuth !== "command") {
      return undefined;
    }
    const statuses =
      isRecord(config.providerStatus) && isRecord(config.providerStatus.providers)
        ? config.providerStatus.providers
        : {};
    const catalogs = (await loadCrabboxProviderCatalogs(binary)).filter((catalog) => {
      if (!catalog.features.includes("fixed-lease-id")) {
        return false;
      }
      if (coordinator) {
        return catalog.coordinatorSupported;
      }
      const status = statuses[catalog.provider];
      return (
        isRecord(status) &&
        isRecord(status.configuration) &&
        status.configuration.state === "explicit"
      );
    });
    const backends = catalogs.flatMap<BackendSuggestion>((catalog) => {
      const shapes: readonly CrabboxMachineShape[] =
        catalog.provider === "azure-sandbox" ? CRABBOX_SANDBOX_TYPES : catalog.machines;
      const offered = listCrabboxMachineOptions(
        undefined,
        shapes.filter(
          (shape) =>
            shape.os !== "windows/normal" && catalog.operatingSystems.some((os) => os === shape.os),
        ),
      );
      const usable = catalog.operatingSystems.filter((os) =>
        offered.some((option) => option.os === os),
      );
      const target = usable.includes("linux") ? "linux" : usable[0];
      if (!target) {
        return [];
      }
      const defaults = new Map<string, string | undefined>(
        usable.map((os) => [os, defaultMachineClass(offered, os)]),
      );
      const machines = offered.map((option) =>
        option.os && defaults.get(option.os) === option.id
          ? Object.assign({}, option, { default: true })
          : option,
      );
      const operatingSystems = usable.map((id) =>
        id === target
          ? { id, label: CRABBOX_OS_LABELS[id], default: true }
          : { id, label: CRABBOX_OS_LABELS[id] },
      );
      const settings = suggestionSettings(catalog.provider, target, defaults.get(target)!);
      return [
        {
          selectors: catalog.selectors,
          suggestion: {
            providerDisplayId: catalog.provider,
            profile: suggestionProfile(settings),
            resolveSelection: ({ os, machine }) => {
              const selectedTarget = usable.find((candidate) => candidate === (os ?? target));
              const selectedClass = selectedTarget
                ? (machine ?? defaults.get(selectedTarget))
                : undefined;
              if (
                !selectedTarget ||
                !selectedClass ||
                !machines.some(
                  (option) => option.os === selectedTarget && option.id === selectedClass,
                )
              ) {
                throw new Error(
                  `Crabbox ${catalog.provider} does not offer ${machine ?? "a machine"} on ${os ?? target}`,
                );
              }
              const selected = suggestionSettings(catalog.provider, selectedTarget, selectedClass);
              const arch = shapes.find(
                (shape) => shape.os === selectedTarget && shape.class === selectedClass,
              )?.arch;
              return {
                profile: suggestionProfile(selected),
                nodeRuntimeTarget: Object.assign(
                  resolveCrabboxNodeRuntimeTarget(selected),
                  arch ? { arch } : {},
                ),
              };
            },
            ...(machines.length ? { machines } : {}),
            operatingSystems,
          },
        },
      ];
    });
    return backends.length > 0 ? { binary, backends } : undefined;
  };

  const loadCatalog = (refresh: boolean | undefined) => {
    if (!refresh && cached && (cached.expiresAt === undefined || Date.now() < cached.expiresAt)) {
      return cached.result;
    }
    const previous = refresh ? undefined : cached?.loaded;
    const current: CachedCatalog = {
      result: discover()
        .catch((error: unknown) => {
          dependencies.warn(`Crabbox profile discovery unavailable: ${String(error)}`);
          return previous;
        })
        .then((loaded) => {
          if (loaded) {
            current.loaded = loaded;
            current.expiresAt = Date.now() + CATALOG_REUSE_MS;
          } else if (cached === current) {
            cached = undefined;
          }
          return loaded;
        }),
    };
    cached = current;
    return current.result;
  };

  const checkReadiness = (binary: string, provider: string, timeoutMs: number) => {
    const existing = readiness.get(provider);
    if (existing && (existing.expiresAt === undefined || Date.now() < existing.expiresAt)) {
      return existing;
    }
    const entry: Readiness = {
      result: checkBackend(binary, provider, timeoutMs).then((reason) => {
        entry.settled = { reason };
        entry.expiresAt = Date.now() + (reason ? NOT_READY_RECHECK_MS : READY_RECHECK_MS);
        return reason;
      }),
      ...(existing?.settled && !existing.settled.reason ? { settled: existing.settled } : {}),
    };
    readiness.set(provider, entry);
    return entry;
  };

  return async ({
    refresh,
    profiles,
    id: requestedId,
    checkTimeoutMs = resolveTimeoutMs("gateway.cloud-backend-check", CRABBOX_DOCTOR_TIMEOUT_MS),
  }) => {
    const catalog = await loadCatalog(refresh);
    if (!catalog) {
      return [];
    }
    const covered = coveredBackends(profiles);
    const visible = catalog.backends.flatMap(({ selectors, suggestion }) => {
      if (selectors.some((selector) => covered.has(selector))) {
        return [];
      }
      const provider = suggestion.providerDisplayId!;
      const id = Object.hasOwn(profiles, provider) ? `crabbox-${provider}` : provider;
      return Object.hasOwn(profiles, id) || (requestedId !== undefined && requestedId !== id)
        ? []
        : [{ id, provider, suggestion }];
    });
    if (refresh) {
      if (requestedId === undefined) {
        readiness.clear();
      }
      for (const { provider } of visible) {
        readiness.delete(provider);
      }
    }
    return await Promise.all(
      visible.map(async ({ id, provider, suggestion }) => {
        const check = checkReadiness(catalog.binary, provider, checkTimeoutMs);
        const result: SuggestedWorkerProfile = Object.assign({ id }, suggestion);
        if (!refresh && !check.settled) {
          result.unavailableReason = "Checking backend…";
          result.checking = true;
          return result;
        }
        const unavailableReason =
          !refresh && check.settled ? check.settled.reason : await check.result;
        if (unavailableReason) {
          result.unavailableReason = unavailableReason;
        }
        return result;
      }),
    );
  };
}
