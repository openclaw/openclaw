import type {
  SuggestedWorkerProfile,
  WorkerProfileSuggestionsDiscovery,
} from "openclaw/plugin-sdk/plugin-entry";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { findCrabboxBinary } from "./crabbox-binary.js";
import { runCrabboxProcess } from "./crabbox-process.js";
import { createCrabboxMachineOptionsResolver } from "./crabbox-worker-machine-options.js";
import { loadCrabboxConfigShow } from "./crabbox-worker-preflight.js";
import { CRABBOX_ENROLLABLE_TARGETS } from "./crabbox-worker-profile.js";
import {
  CRABBOX_DOCTOR_TIMEOUT_MS,
  CRABBOX_MACHINE_CATALOG_TIMEOUT_MS,
} from "./crabbox-worker-timeouts.js";

const STANDARD_CLASSES = ["tiny", "small", "standard", "fast", "large", "beast"];

type Backend = {
  provider: string;
  selectors: string[];
  linuxClasses: Set<string>;
};

type BackendSuggestion = {
  backend: Backend;
  suggestion: Omit<SuggestedWorkerProfile, "id">;
};

function parseBackends(stdout: string, accepts: (entry: Record<string, unknown>) => boolean) {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) {
    throw new Error("Crabbox providers returned invalid JSON");
  }
  return parsed.filter(isRecord).flatMap<Backend>((entry) => {
    const provider = normalizeOptionalString(entry.provider)?.toLowerCase();
    const features = Array.isArray(entry.features) ? entry.features : [];
    const targets = Array.isArray(entry.targets) ? entry.targets : [];
    const catalog = isRecord(entry.classCatalog) ? entry.classCatalog : undefined;
    const linuxClasses = new Set(
      (catalog?.disposition === "mapped" && Array.isArray(catalog.profiles)
        ? catalog.profiles
        : []
      ).flatMap((profile) => {
        const machineClass =
          isRecord(profile) && profile.target === "linux"
            ? normalizeOptionalString(profile.class)
            : undefined;
        return machineClass ? [machineClass] : [];
      }),
    );
    if (
      !provider ||
      !features.includes("fixed-lease-id") ||
      !CRABBOX_ENROLLABLE_TARGETS.some((target) => targets.includes(target)) ||
      linuxClasses.size === 0 ||
      !accepts(entry)
    ) {
      return [];
    }
    const aliases = (Array.isArray(entry.aliases) ? entry.aliases : []).flatMap((alias) => {
      const selector = normalizeOptionalString(alias)?.toLowerCase();
      return selector ? [selector] : [];
    });
    return [{ provider, selectors: [provider, ...aliases], linuxClasses }];
  });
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
    const listing = await runCrabboxProcess([binary, "providers", "--json"], {
      maxOutputBytes: 1024 * 1024,
      killProcessTree: true,
      timeoutMs: CRABBOX_MACHINE_CATALOG_TIMEOUT_MS,
    });
    if (listing.termination !== "exit" || listing.code !== 0) {
      throw new Error(
        `Crabbox providers command failed (${listing.termination}, code ${listing.code})`,
      );
    }
    const backends = parseBackends(listing.stdout, (entry) => {
      if (coordinator) {
        return entry.coordinator === "supported";
      }
      const status = statuses[String(entry.provider)];
      return (
        isRecord(status) &&
        isRecord(status.configuration) &&
        status.configuration.state === "explicit"
      );
    });
    const resolver = createCrabboxMachineOptionsResolver({
      resolveBinary: async () => binary,
      warn: dependencies.warn,
    });
    return await Promise.all(
      backends.map(async (backend) => {
        const machineClass =
          STANDARD_CLASSES.find((candidate) => backend.linuxClasses.has(candidate)) ??
          [...backend.linuxClasses][0]!;
        const settings = {
          provider: backend.provider,
          target: "linux",
          class: machineClass,
          ttl: "4h",
          idleTimeout: "45m",
          warmImage: true,
        };
        const [unavailableReason, machines, operatingSystems] = await Promise.all([
          checkBackend(binary, backend.provider),
          resolver.listMachineOptions(settings).catch(() => undefined),
          resolver.listOperatingSystems(settings).catch(() => undefined),
        ]);
        return {
          backend,
          suggestion: {
            providerDisplayId: backend.provider,
            profile: {
              provider: "crabbox",
              install: "bundle",
              suspendAfter: "45m",
              settings,
            },
            nodeRuntimeTarget: { platform: "linux" },
            ...(machines?.length ? { machines } : {}),
            ...(operatingSystems?.length ? { operatingSystems } : {}),
            ...(unavailableReason ? { unavailableReason } : {}),
          },
        };
      }),
    );
  };

  return async ({ refresh, profiles }) => {
    if (refresh || !cached) {
      cached = discover().catch((error: unknown) => {
        dependencies.warn(`Crabbox profile discovery unavailable: ${String(error)}`);
        return [];
      });
    }
    const covered = coveredBackends(profiles);
    return (await cached).flatMap(({ backend, suggestion }) => {
      if (backend.selectors.some((selector) => covered.has(selector))) {
        return [];
      }
      const id = Object.hasOwn(profiles, backend.provider)
        ? `crabbox-${backend.provider}`
        : backend.provider;
      return Object.hasOwn(profiles, id) ? [] : [{ id, ...suggestion }];
    });
  };
}
