import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isMissingPathError } from "../../src/infra/errno.js";
import { isPathInside } from "../../src/infra/path-guards.js";
import type { PluginCache } from "../../src/plugins/plugin-cache.types.js";
import { observeNativeCaptureOwnerForTest } from "../../src/plugins/plugin-capture-native-resource.client.js";
import { observeAdmissionBindingsForTest } from "../../src/plugins/plugin-native-admission-state.js";
import type { AdmissionState } from "../../src/plugins/plugin-native-admission-state.types.js";
import { inspectLocalPluginCaptureForTest } from "../../src/plugins/plugin-source-capture-directory.js";
import { subscribePluginNativeLoads } from "../../src/plugins/plugin-source-capture-native-loads.js";
import { resolvePluginSourceCapturesDirectory } from "../../src/plugins/plugin-source-capture-path.js";
import type { AttachmentBrokerHost } from "../../src/process/spawn-broker/host-contract.js";

const script = fileURLToPath(new URL("../fixtures/mxc-capture-owner.ps1", import.meta.url));
function captureLayout(generation: string): "ordinary" | "compact" | undefined {
  const name = path.basename(generation);
  if (/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u.test(name)) {
    return "ordinary";
  }
  return /^[a-z0-9]{25}$/u.test(name) ? "compact" : undefined;
}

/** Track only lease facts originating in this test's state. No observer retires a resource. */
export function observeFixtureClaimOwnership(stateRoot: string, currentPhase?: () => string) {
  const bindings = new Map<AdmissionState, Map<object, PluginCache>>();
  const sources = new WeakMap<object, { id: number; phase: string }>();
  let nextId = 0;
  const probes = new Map<"allocated" | "released" | "retained-until-exit" | "load", Set<string>>();
  const resources = new DisposableStack();
  function record(
    kind: "allocated" | "released" | "retained-until-exit" | "load",
    filename: string,
  ) {
    if (isPathInside(stateRoot, filename)) {
      const files = probes.get(kind) ?? new Set<string>();
      files.add(filename);
      probes.set(kind, files);
    }
  }
  resources.defer(subscribePluginNativeLoads((file) => record("load", file)));
  resources.defer(observeNativeCaptureOwnerForTest(record));
  resources.defer(
    observeAdmissionBindingsForTest((cache, state, scope) => {
      if (path.relative(stateRoot, state.captureStorage.stateDir) === "") {
        const scopes = bindings.get(state) ?? new Map<object, PluginCache>();
        scopes.set(scope, cache);
        if (currentPhase && !sources.has(scope)) {
          sources.set(scope, { id: ++nextId, phase: currentPhase() });
        }
        bindings.set(state, scopes);
      }
    }),
  );
  return {
    [Symbol.dispose]() {
      resources.dispose();
    },
    counts(generation: string, caseCache?: PluginCache) {
      const count = (kind: Parameters<typeof record>[0]) =>
        [...(probes.get(kind) ?? [])].filter((file) => isPathInside(generation, file)).length;
      const owners = {
        caseCache: 0,
        processCache: 0,
        operationCache: 0,
        otherBorrowers: 0,
        boundPins: 0,
        boundRoots: 0,
      };
      const borrowers = new Map<number, { id: number; phase: string; role: string }>();
      for (const [state, bindingsForState] of bindings) {
        const pins = [...state.pins.keys()].filter((file) => isPathInside(generation, file));
        const roots = [...state.roots].filter((root) => isPathInside(generation, root.directory));
        if (pins.length + roots.length === 0) {
          continue;
        }
        owners.boundPins += pins.length;
        owners.boundRoots += roots.length;
        for (const scope of state.borrowers) {
          const cache = bindingsForState.get(scope);
          const first = sources.get(scope);
          if (first && borrowers.size < 16) {
            const role = cache && cache === caseCache ? "case" : (cache?.kind ?? "unknown");
            borrowers.set(first.id, { ...first, role });
          }
          if (!cache) {
            owners.otherBorrowers++;
          } else if (cache === caseCache) {
            owners.caseCache++;
          } else if (cache.kind === "process") {
            owners.processCache++;
          } else {
            owners.operationCache++;
          }
        }
      }
      return {
        ...owners,
        ...(currentPhase ? { borrowers: [...borrowers.values()] } : {}),
        ...inspectLocalPluginCaptureForTest(generation),
        loadEvents: count("load"),
        brokerRetentionAcknowledgements: count("retained-until-exit"),
        allocatedRoots: count("allocated"),
        releasedRoots: count("released"),
      };
    },
  };
}

/** Read the same generation's counters after its journal disappears, without reopening its token. */
export function describeFixtureClaimHistory(
  pairs: ReadonlyArray<readonly [string, string]>,
  journals: Set<string>,
  observer: ReturnType<typeof observeFixtureClaimOwnership>,
  cache?: PluginCache,
) {
  const paired = new Set(pairs.map(([, journal]) => journal));
  for (const journal of paired) {
    journals.add(journal);
  }
  if (journals.size > 8) {
    throw new Error("MXC fixture exceeded its eight witnessed capture generations.");
  }
  return [...journals].map((journal, index) => {
    const generation = path.dirname(journal);
    return {
      id: index + 1,
      layout: captureLayout(generation),
      paired: paired.has(journal),
      ownership: observer.counts(generation, cache),
    };
  });
}

export function matchesFixtureRemovalFailure(failure: unknown, root: string) {
  const errors: unknown[] = failure instanceof AggregateError ? failure.errors : [failure];
  return errors.some(
    (error) =>
      isRecord(error) && error.code === "EPERM" && error.syscall === "rm" && error.path === root,
  );
}

async function physical(file: string, directory: boolean) {
  try {
    const stat = await fs.lstat(file);
    return (
      (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
      path.relative(file, await fs.realpath(file)) === ""
    );
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
    return false;
  }
}

function layoutCounts() {
  return {
    generations: 0,
    databases: 0,
    journals: 0,
    owned: 0,
    retained: 0,
    references: 0,
    pendingNative: 0,
  };
}

export async function inspectFixtureCaptureRoots(root: string) {
  const counts = { ordinary: layoutCounts(), compact: layoutCounts(), capped: false };
  const pairs: Array<[string, string]> = [];
  const tmp = path.join(root, "tmp");
  if (!(await physical(root, true)) || !(await physical(tmp, true))) {
    return { counts, pairs };
  }
  let visited = 0;
  const parent = resolvePluginSourceCapturesDirectory(root);
  if (!(await physical(parent, true))) {
    return { counts, pairs };
  }
  const listing = await fs.opendir(parent);
  for await (const entry of listing) {
    if (++visited > 64) {
      counts.capped = true;
      return { counts, pairs };
    }
    const generation = path.join(parent, entry.name);
    const layout = captureLayout(generation);
    if (!entry.isDirectory() || !layout || !(await physical(generation, true))) {
      continue;
    }
    const local = inspectLocalPluginCaptureForTest(await fs.realpath(generation));
    const count = counts[layout];
    count.generations++;
    count.owned += Number(local.owned);
    count.retained += Number(local.retained);
    count.references += local.references;
    count.pendingNative += local.pendingNative;
    const database = path.join(generation, "owner.sqlite");
    const journal = path.join(generation, "owner.sqlite-journal");
    const hasDatabase = await physical(database, false);
    const hasJournal = await physical(journal, false);
    count.databases += Number(hasDatabase);
    count.journals += Number(hasJournal);
    if (hasDatabase && hasJournal) {
      pairs.push([database, journal]);
    }
  }
  return { counts, pairs };
}

async function inspectNative(input: unknown): Promise<unknown> {
  const read = promisify(execFile)(
    "pwsh.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", script],
    {
      timeout: 10_000,
      maxBuffer: 16_384,
      windowsHide: true,
      encoding: "utf8",
    },
  );
  // These identities and resource names travel only on a pipe. Neither the native
  // helper's failures nor its raw input become part of a CI receipt.
  read.child.stdin?.on("error", () => {});
  read.child.stdin?.end(JSON.stringify(input));
  const { stdout } = await read;
  return JSON.parse(stdout);
}

type KnownOwner = { pid: number; born: string; role: "fixture" | "broker" };
export async function identifyFixtureOwners(
  brokers: AttachmentBrokerHost[],
): Promise<KnownOwner[]> {
  const known = [process.pid, ...brokers.flatMap((broker) => (broker.pid ? [broker.pid] : []))];
  if (known.length > 32) {
    return [];
  }
  const found = await inspectNative({ mode: "identities", pids: known });
  if (!Array.isArray(found)) {
    throw new Error("Capture owner identity observation unavailable.");
  }
  return found.flatMap((item: { pid?: unknown; born?: unknown }) => {
    if (
      typeof item?.pid !== "number" ||
      typeof item.born !== "string" ||
      !/^\d{15,19}$/u.test(item.born)
    ) {
      return [];
    }
    const { pid, born } = item;
    // Revalidate the same still-attached handle after the OS birth-time read.
    if (pid === process.pid) {
      return [{ pid, born, role: "fixture" } as KnownOwner];
    }
    if (brokers.some((broker) => broker.pid === pid && !broker.nativeResourceAdmissionClosed)) {
      return [{ pid, born, role: "broker" } as KnownOwner];
    }
    return [];
  });
}

export async function inspectWindowsCaptureHolder(root: string, identities: KnownOwner[]) {
  const { pairs, counts } = await inspectFixtureCaptureRoots(root);
  if (
    counts.capped ||
    pairs.length !== 1 ||
    counts.ordinary.databases + counts.compact.databases !== 1 ||
    counts.ordinary.journals + counts.compact.journals !== 1
  ) {
    return { status: "no-exact-pair" };
  }
  const result = await inspectNative({ mode: "holders", files: pairs[0] });
  if (!Array.isArray(result) || result.length > 64) {
    return { status: "unavailable" };
  }
  const roles = { fixture: 0, broker: 0, unknown: 0 };
  for (const owner of result) {
    const known = identities.find(({ pid, born }) => pid === owner?.pid && born === owner?.born);
    roles[known?.role ?? "unknown"]++;
  }
  return { status: result.length ? "listed" : "empty-inconclusive", ...roles };
}
