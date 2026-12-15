import type {
  SuggestedWorkerProfile,
  WorkerProfileSuggestionsDiscovery,
} from "openclaw/plugin-sdk/plugin-entry";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { findCrabboxBinary } from "./crabbox-binary.js";
import { runCrabboxProcess } from "./crabbox-process.js";
import {
  type CrabboxCatalog,
  listCrabboxCatalogMachineOptions,
  listCrabboxCatalogOperatingSystems,
  loadCrabboxProviderCatalogs,
} from "./crabbox-worker-machine-options.js";
import { loadCrabboxConfigShow } from "./crabbox-worker-preflight.js";
import { parseCrabboxProfile, resolveCrabboxNodeRuntimeTarget } from "./crabbox-worker-profile.js";
import { CRABBOX_DOCTOR_TIMEOUT_MS } from "./crabbox-worker-timeouts.js";

const STANDARD_CLASSES = ["tiny", "small", "standard", "fast", "large", "beast"];

type BackendSuggestion = {
  selectors: string[];
  suggestion: Omit<SuggestedWorkerProfile, "id">;
};

function defaultSelection(catalog: CrabboxCatalog) {
  const target = catalog.operatingSystems.includes("linux") ? "linux" : catalog.operatingSystems[0];
  const classes = catalog.machines
    .filter((machine) => machine.os === target)
    .map((machine) => machine.class);
  const machineClass =
    STANDARD_CLASSES.find((candidate) => classes.includes(candidate)) ?? classes[0];
  return target && machineClass ? { target, machineClass } : undefined;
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
  return message || "Crabbox reports this backend is not ready.";
}

async function checkBackend(binary: string, provider: string): Promise<string | undefined> {
  try {
    const result = await runCrabboxProcess([binary, "doctor", "--provider", provider, "--json"], {
      maxOutputBytes: 256 * 1024,
      killProcessTree: true,
      timeoutMs: CRABBOX_DOCTOR_TIMEOUT_MS,
    });
    if (result.termination !== "exit") {
      return "Crabbox did not finish checking this backend. Refresh to try again.";
    }
    return doctorReadiness(result.stdout);
  } catch {
    return "Crabbox could not check this backend. Refresh to try again.";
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
  let cached: Promise<BackendSuggestion[]> | undefined;

  const discover = async (): Promise<BackendSuggestion[]> => {
    const binary = findCrabboxBinary({ pathEnv: process.env.PATH });
    if (!binary) {
      return [];
    }
    const config = await loadCrabboxConfigShow({ binary });
    if (!isRecord(config)) {
      return [];
    }
    const coordinator = normalizeOptionalString(config.coordinator);
    if (coordinator && config.brokerAuth !== "configured" && config.brokerAuth !== "command") {
      return [];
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
    const suggestions = await Promise.all(
      catalogs.map(async (catalog): Promise<BackendSuggestion | undefined> => {
        const selection = defaultSelection(catalog);
        if (!selection) {
          return undefined;
        }
        const settings = {
          provider: catalog.provider,
          target: selection.target,
          class: selection.machineClass,
          ttl: "4h",
          idleTimeout: "45m",
          warmImage: true,
        };
        const parsed = parseCrabboxProfile(settings);
        const machines = listCrabboxCatalogMachineOptions(parsed, catalog);
        const operatingSystems = listCrabboxCatalogOperatingSystems(parsed, catalog);
        const unavailableReason = await checkBackend(binary, catalog.provider);
        return {
          selectors: catalog.selectors,
          suggestion: {
            providerDisplayId: catalog.provider,
            profile: {
              provider: "crabbox",
              install: "bundle",
              suspendAfter: "45m",
              settings,
            },
            resolveNodeRuntimeTarget: ({ os, machine }) =>
              resolveCrabboxNodeRuntimeTarget(settings, machine, os),
            ...(machines.length ? { machines } : {}),
            ...(operatingSystems.length ? { operatingSystems } : {}),
            ...(unavailableReason ? { unavailableReason } : {}),
          },
        };
      }),
    );
    return suggestions.filter((entry) => entry !== undefined);
  };

  const load = (refresh: boolean | undefined) => {
    if (!refresh && cached) {
      return cached;
    }
    const pending = discover().catch((error: unknown) => {
      dependencies.warn(`Crabbox profile discovery unavailable: ${String(error)}`);
      return undefined;
    });
    const current = pending.then((result) => {
      if (!result || result.some(({ suggestion }) => suggestion.unavailableReason)) {
        if (cached === current) {
          cached = undefined;
        }
      }
      return result ?? [];
    });
    cached = current;
    return current;
  };

  return async ({ refresh, profiles }) => {
    const suggestions = await load(refresh);
    const covered = coveredBackends(profiles);
    return suggestions.flatMap(({ selectors, suggestion }) => {
      if (selectors.some((selector) => covered.has(selector))) {
        return [];
      }
      const provider = suggestion.providerDisplayId!;
      const id = Object.hasOwn(profiles, provider) ? `crabbox-${provider}` : provider;
      return Object.hasOwn(profiles, id) ? [] : [{ id, ...suggestion }];
    });
  };
}
