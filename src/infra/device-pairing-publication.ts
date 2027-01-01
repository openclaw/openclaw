import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { freezeTrustedJsonSnapshot } from "../shared/immutable-data.js";
import type { OpenClawStateDatabaseReadAdmission } from "../state/openclaw-state-db-async-lifecycle.js";
import {
  registerOpenClawStateDatabaseAsyncResource,
  registerOpenClawStateDatabaseLifecycleListener,
} from "../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import type { PairedDeviceTokenIdentity } from "./device-pairing-core.types.js";
import { isPairedDeviceTokenIdentityCurrent } from "./device-pairing-identity.js";
import type {
  DevicePairingBinding,
  DevicePairingBindingFact,
  DevicePairingCommitReceipt,
  DevicePairingNodeSnapshot,
} from "./device-pairing-read.types.js";
import type { DeviceAuthToken, PairedDevice } from "./device-pairing.types.js";

type NodeLifetimes = Map<string, Readonly<{ digest: string }>>;

const recordedUses = new WeakSet<DeviceAuthToken>();

export function hasRecordedTokenUse(token: DeviceAuthToken): boolean {
  return recordedUses.has(token);
}

function copyPublishedDevice(
  device: PairedDevice | null,
  previous: PairedDevice | null | undefined,
) {
  const copy = structuredClone(device);
  for (const [role, token] of Object.entries(copy?.tokens ?? {})) {
    const prior = previous?.tokens?.[role];
    if (
      token.rotatedAtMs !== undefined &&
      prior?.token === token.token &&
      (prior.lastUsedAtMs !== token.lastUsedAtMs || recordedUses.has(prior))
    ) {
      recordedUses.add(token);
    }
  }
  return copy;
}

type Publication = {
  identity: string;
  canonicalPath: string;
  epoch: number;
  revision?: string;
  blocked: boolean;
  mutation?: object;
  complete: boolean;
  rows: Map<string, DevicePairingBinding | null>;
  devices: Record<string, PairedDevice | null>;
  nodes?: DevicePairingNodeSnapshot;
  nodeLifetimes: NodeLifetimes;
  pending: Set<() => void>;
};

const publications = resolveGlobalSingleton(
  Symbol.for("openclaw.devicePairingPublications"),
  () => {
    const state = new Map<string, Publication>();
    registerOpenClawStateDatabaseAsyncResource({
      phase: "after-resources",
      async close(identity) {
        for (const [path, publication] of state) {
          if (
            !identity ||
            publication.identity === identity.key ||
            publication.canonicalPath === identity.canonicalPath
          ) {
            state.delete(path);
          }
        }
      },
    });
    registerOpenClawStateDatabaseLifecycleListener((event) => {
      if (event.kind === "opened") {
        return;
      }
      for (const [path, publication] of state) {
        if (path === event.path || publication.identity === event.identity?.key) {
          state.delete(path);
        }
      }
    });
    return state;
  },
);

export function invalidateDevicePairingNodeSnapshot(path: string): void {
  const publication = publications.get(path);
  if (publication) {
    publication.epoch++;
    publication.nodes = undefined;
    publication.devices = Object.create(null);
    publication.complete = false;
  }
}

function discardPublication(publication: Publication) {
  for (const [alias, current] of publications) {
    if (current === publication) {
      publications.delete(alias);
    }
  }
}

const nodeLifetimesByDatabase = resolveGlobalSingleton(
  Symbol.for("openclaw.devicePairingNodeLifetimes"),
  () => new WeakMap<SharedArrayBuffer, { epoch: bigint; nodes: NodeLifetimes }>(),
);

function nodeLifetimesForDatabase(admission: OpenClawStateDatabaseReadAdmission): NodeLifetimes {
  const lifetime = admission.captureIntegrity?.().lifetime;
  if (!lifetime) {
    return new Map();
  }
  const held = nodeLifetimesByDatabase.get(lifetime.revision);
  if (held?.epoch === lifetime.epoch) {
    return held.nodes;
  }
  const nodes: NodeLifetimes = new Map();
  nodeLifetimesByDatabase.set(lifetime.revision, { epoch: lifetime.epoch, nodes });
  return nodes;
}

export function captureDevicePairingPublication(admission: OpenClawStateDatabaseReadAdmission) {
  const path = admission.databasePath;
  const { identity } = admission;
  let publication = publications.get(identity.key) ?? publications.get(identity.canonicalPath);
  if (publication && publication.identity !== identity.key) {
    discardPublication(publication);
    publication = undefined;
  }
  if (!publication) {
    publication = {
      identity: identity.key,
      canonicalPath: identity.canonicalPath,
      epoch: 0,
      blocked: false,
      complete: false,
      rows: new Map(),
      nodeLifetimes: nodeLifetimesForDatabase(admission),
      devices: Object.create(null),
      pending: new Set(),
    };
  }
  publications.set(path, publication);
  publications.set(identity.canonicalPath, publication);
  publications.set(identity.key, publication);
  const captured = publication;
  const epoch = captured.epoch;
  const install = (rows: readonly DevicePairingBindingFact[], previous = captured.devices) => {
    for (const row of rows) {
      const held = captured.nodeLifetimes.get(row.deviceId);
      if (held && held.digest !== nodeLifetimeDigest(row.device, row.binding)) {
        captured.nodeLifetimes.delete(row.deviceId);
      }
      captured.rows.set(row.deviceId, row.binding ? { ...row.binding } : null);
      captured.devices[row.deviceId] = copyPublishedDevice(row.device, previous[row.deviceId]);
    }
  };
  return {
    readDevice(deviceId: string) {
      for (const service of captured.pending) {
        service();
      }
      if (publications.get(path) !== captured || captured.blocked) {
        return undefined;
      }
      const device = captured.devices[deviceId];
      return device === undefined && !captured.complete
        ? undefined
        : copyPublishedDevice(device ?? null, device);
    },
    isCurrent: () =>
      publications.get(path) === captured && captured.epoch === epoch && !captured.mutation,
    completeRevision: () =>
      !captured.blocked && captured.complete ? captured.revision : undefined,
    readNodes() {
      for (const service of captured.pending) {
        service();
      }
      if (publications.get(path) !== captured || captured.blocked || !captured.complete) {
        return undefined;
      }
      if (!captured.nodes) {
        const bindings = new Map<string, DevicePairingBinding>();
        for (const [deviceId, binding] of captured.rows) {
          if (binding) {
            bindings.set(deviceId, Object.freeze({ ...binding }));
          }
        }
        const paired = Object.values(captured.devices)
          .filter((device) => device !== null)
          .toSorted((a, b) => b.approvedAtMs - a.approvedAtMs);
        captured.nodes = Object.freeze({ paired: freezeTrustedJsonSnapshot(paired), bindings });
      }
      return captured.nodes;
    },
    fail() {
      if (publications.get(path) === captured && captured.epoch === epoch) {
        captured.blocked = true;
        captured.nodes = undefined;
      }
    },
    publish(
      revision: string,
      rows: readonly DevicePairingBindingFact[] | undefined,
      complete = false,
    ) {
      if (publications.get(path) !== captured || captured.epoch !== epoch || captured.mutation) {
        return false;
      }
      if (!rows) {
        if (captured.revision !== revision || !captured.complete) {
          throw new Error("Pairing publication cannot reuse an unknown revision");
        }
        captured.blocked = false;
        return true;
      }
      if (captured.revision !== revision) {
        captured.epoch++;
        captured.nodes = undefined;
        captured.complete = false;
      }
      const previous = captured.devices;
      if (complete) {
        captured.rows.clear();
        captured.devices = Object.create(null);
      }
      captured.revision = revision;
      install(rows, previous);
      if (complete) {
        for (const id of captured.nodeLifetimes.keys()) {
          if (!captured.rows.has(id)) {
            captured.nodeLifetimes.delete(id);
          }
        }
      }
      captured.complete ||= complete;
      captured.blocked = false;
      return true;
    },
    beginMutation() {
      captured.epoch++;
      const mutation = {};
      captured.mutation = mutation;
      return {
        publish(receipt: DevicePairingCommitReceipt) {
          if (publications.get(path) !== captured || captured.mutation !== mutation) {
            return;
          }
          captured.complete &&= receipt.beforeRevision === captured.revision;
          if (receipt.revision !== captured.revision || receipt.changed.length > 0) {
            captured.nodes = undefined;
          }
          install(receipt.changed);
          captured.revision = receipt.revision;
          captured.blocked = false;
          captured.mutation = undefined;
          captured.epoch++;
        },
        finish(settled: boolean, nativeStopped?: Promise<void>) {
          if (captured.mutation !== mutation) {
            return;
          }
          if (settled) {
            captured.mutation = undefined;
            captured.epoch++;
          } else {
            // A later delta cannot establish which rows survived an uncertain commit.
            captured.rows.clear();
            captured.devices = Object.create(null);
            captured.nodes = undefined;
            captured.revision = undefined;
            captured.complete = false;
            captured.blocked = true;
            void nativeStopped?.then(() => {
              if (captured.mutation === mutation) {
                discardPublication(captured);
              }
            });
          }
        },
      };
    },
    servicePending(service: () => void) {
      captured.pending.add(service);
      return () => captured.pending.delete(service);
    },
  };
}

function currentDevicePublication(deviceId: string, baseDir?: string): Publication {
  const path = resolveOpenClawStateSqlitePath(
    baseDir ? { ...process.env, OPENCLAW_STATE_DIR: baseDir } : process.env,
  );
  const publication = publications.get(path);
  for (const service of publication?.pending ?? []) {
    service();
  }
  if (
    !publication ||
    publication.blocked ||
    (!publication.complete && !publication.rows.has(deviceId))
  ) {
    throw new Error("Device pairing authority requires a current worker publication");
  }
  return publication;
}

export function getPublishedPairedDeviceBinding(
  deviceId: string,
  baseDir?: string,
): DevicePairingBinding | null {
  const publication = currentDevicePublication(deviceId, baseDir);
  const binding = publication.rows.get(deviceId);
  return binding ? { ...binding } : null;
}

function nodeLifetimeDigest(
  device: PairedDevice | null | undefined,
  binding: DevicePairingBinding | null | undefined,
): string | undefined {
  if (!device || !binding?.generation) {
    return undefined;
  }
  const node = device.tokens?.node;
  const operator = device.tokens?.operator;
  return sha256Hex(
    JSON.stringify([
      binding.identity,
      binding.generation,
      node?.person?.profileId,
      node?.approval?.peerKey,
      node?.issuer?.generation,
      operator?.person?.profileId,
      operator?.approval?.peerKey,
      operator?.issuer?.generation,
    ]),
  );
}

function confirmedHeldLifetime(publication: Publication | undefined, deviceId: string) {
  return publication?.rows.has(deviceId) ? publication.nodeLifetimes.get(deviceId) : undefined;
}

export function peekPublishedNodePairingLifetime(deviceId: string) {
  return confirmedHeldLifetime(publications.get(resolveOpenClawStateSqlitePath()), deviceId);
}

export function findPublishedNodePairingLifetime(
  deviceId: string,
  databasePath = resolveOpenClawStateSqlitePath(),
) {
  const publication = publications.get(databasePath);
  for (const service of publication?.pending ?? []) {
    service();
  }
  if (!publication || publication.blocked || publication.mutation) {
    return undefined;
  }
  const held = confirmedHeldLifetime(publication, deviceId);
  if (held) {
    return held;
  }
  const digest = nodeLifetimeDigest(publication.devices[deviceId], publication.rows.get(deviceId));
  if (!digest) {
    return undefined;
  }
  const lifetime = Object.freeze({ digest });
  publication.nodeLifetimes.set(deviceId, lifetime);
  return lifetime;
}

function resolvePublishedPairedDeviceTokenExact(
  identity: PairedDeviceTokenIdentity,
  role: string,
  scopes: readonly string[],
): DeviceAuthToken | null {
  const device = currentDevicePublication(identity.deviceId).devices[identity.deviceId];
  const token = device?.tokens?.[role];
  const granted = token?.scopes;
  return device &&
    token &&
    granted &&
    granted.length === scopes.length &&
    granted.every((scope) => scopes.includes(scope)) &&
    isPairedDeviceTokenIdentityCurrent(device, role, identity, scopes)
    ? token
    : null;
}

export function isPublishedPairedDeviceTokenExact(
  identity: PairedDeviceTokenIdentity,
  role: string,
  scopes: readonly string[],
): boolean {
  return resolvePublishedPairedDeviceTokenExact(identity, role, scopes) !== null;
}

export function getPublishedPairedDeviceTokenGrant(
  identity: PairedDeviceTokenIdentity,
  role: string,
  scopes: readonly string[],
): Pick<DeviceAuthToken, "person" | "issuer"> | null {
  const token = resolvePublishedPairedDeviceTokenExact(identity, role, scopes);
  return token
    ? { person: structuredClone(token.person), issuer: structuredClone(token.issuer) }
    : null;
}
