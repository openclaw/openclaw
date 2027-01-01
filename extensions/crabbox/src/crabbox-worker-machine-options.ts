import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { WorkerProfile, WorkerProvider } from "openclaw/plugin-sdk/plugin-entry";
import {
  asPositiveSafeInteger,
  isRecord,
  normalizeOptionalString as nonEmptyString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { runCrabboxProcess } from "./crabbox-process.js";
import { CRABBOX_SANDBOX_TYPES } from "./crabbox-worker-machine-types.js";
import {
  type CrabboxMachineShape,
  type CrabboxOperatingSystem,
  CRABBOX_ENROLLABLE_TARGETS,
  CRABBOX_OS_LABELS,
  isCrabboxSetupTargetCompatible,
  listCrabboxMachineOptions,
  parseCrabboxProfile,
} from "./crabbox-worker-profile.js";
import { resolveCrabboxMachineCatalogTimeoutMs } from "./crabbox-worker-timeouts.js";

export type CrabboxCatalog = {
  provider: string;
  selectors: string[];
  features: string[];
  coordinatorSupported: boolean;
  operatingSystems: CrabboxOperatingSystem[];
  machines: CrabboxMachineShape[];
};
type CrabboxMachineShapes = ReadonlyMap<string, CrabboxCatalog>;

type CrabboxMachineOptionsResolverDependencies = {
  resolveBinary: (explicit?: string) => Promise<string>;
  warn: (message: string) => void;
};

function parseCrabboxProviderCatalogs(stdout: string): CrabboxCatalog[] {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) {
    throw new Error("Crabbox providers returned invalid JSON");
  }
  return parsed.flatMap<CrabboxCatalog>((entry) => {
    if (!isRecord(entry)) {
      return [];
    }
    const provider = nonEmptyString(entry.provider)?.toLowerCase();
    if (!provider) {
      return [];
    }
    const targets = Array.isArray(entry.targets) ? entry.targets : [];
    const operatingSystems = CRABBOX_ENROLLABLE_TARGETS.filter((os) => targets.includes(os));
    const profiles =
      isRecord(entry.classCatalog) &&
      entry.classCatalog.disposition === "mapped" &&
      Array.isArray(entry.classCatalog.profiles)
        ? entry.classCatalog.profiles.filter(isRecord)
        : [];
    const machines = operatingSystems.flatMap<CrabboxMachineShape>((os) => {
      const [target, windowsMode] = os.split("/");
      const matching = profiles.filter(
        (raw) =>
          raw.target === target && (windowsMode === undefined || raw.windowsMode === windowsMode),
      );
      const amd64 = matching.some((raw) => raw.architecture === "amd64");
      return matching.flatMap<CrabboxMachineShape>((raw) => {
        if ((amd64 && raw.architecture !== "amd64") || !isRecord(raw.primary)) {
          return [];
        }
        const machineClass = nonEmptyString(raw.class);
        if (!machineClass) {
          return [];
        }
        const cpu = asPositiveSafeInteger(raw.primary.vcpu);
        const memory = raw.primary.memory;
        const memoryGb =
          isRecord(memory) && (memory.unit === "GB" || memory.unit === "GiB")
            ? asPositiveSafeInteger(memory.value)
            : undefined;
        const arch =
          raw.architecture === "amd64" ? "x64" : raw.architecture === "arm64" ? "arm64" : undefined;
        return [
          {
            class: machineClass,
            os,
            ...(cpu ? { cpu } : {}),
            ...(memoryGb ? { memoryGb } : {}),
            ...(arch ? { arch } : {}),
          },
        ];
      });
    });
    const selectors = [provider, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].flatMap(
      (value) => {
        const selector = nonEmptyString(value)?.toLowerCase();
        return selector ? [selector] : [];
      },
    );
    const features = (Array.isArray(entry.features) ? entry.features : []).filter(
      (feature): feature is string => typeof feature === "string",
    );
    return [
      {
        provider,
        selectors,
        features,
        coordinatorSupported: entry.coordinator === "supported" || entry.coordinator === "required",
        operatingSystems,
        machines,
      },
    ];
  });
}

export async function loadCrabboxProviderCatalogs(binary: string): Promise<CrabboxCatalog[]> {
  const result = await runCrabboxProcess([binary, "providers", "--json"], {
    maxOutputBytes: 1024 * 1024,
    killProcessTree: true,
    timeoutMs: resolveCrabboxMachineCatalogTimeoutMs(),
  });
  if (result.termination !== "exit" || result.code !== 0) {
    throw new Error(
      `Crabbox providers command failed (${result.termination}, code ${result.code})`,
    );
  }
  return parseCrabboxProviderCatalogs(result.stdout);
}

function listCrabboxCatalogMachineOptions(
  parsed: ReturnType<typeof parseCrabboxProfile>,
  catalog: CrabboxCatalog | undefined,
) {
  const sandbox = parsed.provider === "azure-sandbox";
  const shapes = sandbox ? CRABBOX_SANDBOX_TYPES : catalog?.machines;
  return listCrabboxMachineOptions(
    parsed.type ?? (sandbox && parsed.class ? "2cpu-4gib" : parsed.class),
    catalog && shapes?.filter(({ os }) => isCrabboxSetupTargetCompatible(parsed, os)),
    parsed.target,
  );
}

function listCrabboxCatalogOperatingSystems(
  parsed: ReturnType<typeof parseCrabboxProfile>,
  catalog: CrabboxCatalog | undefined,
) {
  return (catalog?.operatingSystems ?? [])
    .filter((id) => isCrabboxSetupTargetCompatible(parsed, id))
    .map((id) => {
      const label = CRABBOX_OS_LABELS[id];
      return id === parsed.target ? { id, label, default: true } : { id, label };
    });
}

function createCrabboxMachineCatalogResolver(
  dependencies: CrabboxMachineOptionsResolverDependencies,
) {
  const machineShapesByBinary = new Map<string, Promise<CrabboxMachineShapes>>();
  const loadMachineShapes = async (binary: string): Promise<CrabboxMachineShapes> =>
    new Map(
      (await loadCrabboxProviderCatalogs(binary)).flatMap((catalog) =>
        catalog.selectors.map((selector) => [selector, catalog] as const),
      ),
    );

  return async (provider: string, explicitBinary?: string): Promise<CrabboxCatalog | undefined> => {
    const binary = await dependencies.resolveBinary(explicitBinary);
    let shapes = machineShapesByBinary.get(binary);
    if (!shapes) {
      shapes = loadMachineShapes(binary).catch((error: unknown) => {
        machineShapesByBinary.delete(binary);
        dependencies.warn(`Crabbox machine shapes unavailable: ${coerceErrorMessage(error)}`);
        return new Map();
      });
      machineShapesByBinary.set(binary, shapes);
    }
    return (await shapes).get(provider);
  };
}

export function createCrabboxMachineOptionsResolver(
  dependencies: CrabboxMachineOptionsResolverDependencies,
): Required<Pick<WorkerProvider, "listMachineOptions" | "listOperatingSystems">> {
  const resolveMachineCatalog = createCrabboxMachineCatalogResolver(dependencies);
  const resolveCatalog = async (profile: WorkerProfile) => {
    const parsed = parseCrabboxProfile(profile);
    const catalog = await resolveMachineCatalog(parsed.provider, parsed.binary);
    return { parsed, catalog };
  };
  return {
    async listMachineOptions(profile) {
      const { parsed, catalog } = await resolveCatalog(profile);
      return listCrabboxCatalogMachineOptions(parsed, catalog);
    },
    async listOperatingSystems(profile) {
      const { parsed, catalog } = await resolveCatalog(profile);
      return listCrabboxCatalogOperatingSystems(parsed, catalog);
    },
  };
}
