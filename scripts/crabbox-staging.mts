import { createHash, randomUUID, type Hash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  opendirSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statfsSync,
  writeFileSync,
  type BigIntStats,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { inflateSync } from "node:zlib";
import { z } from "zod";
import {
  crabboxArtifactEvidenceSchema,
  crabboxArtifactIdentitySchema,
  flushDescriptor as syncFile,
  flushDirectory as syncDirectory,
  preserveCrabboxArtifacts,
  sameInventory,
  verifyPreservedCrabboxArtifacts,
  type CrabboxArtifactEvidence,
  type CrabboxArtifactIdentity,
} from "./crabbox-staging-artifacts.mts";
import {
  captureClaimNamespace,
  claimNamespaceSchema,
  verifyNoStagingClaims,
  type ClaimNamespace,
} from "./crabbox-staging-claims.mts";
import {
  captureDirectoryIdentity as identity,
  sameDirectoryIdentity,
  upgradeDirectoryIdentity,
} from "./crabbox-staging-identity.mts";
import { canRecordStaging, stagingPrefix } from "./crabbox-staging-location.mts";
import {
  headerLimit,
  readBounded,
  receiptName,
  writerClosureName,
} from "./crabbox-staging-metadata.mts";
import {
  currentProcessProvenance,
  currentBootTimeNs,
  processDomain,
  processProvenanceSchema,
  type ProcessProvenance,
} from "./crabbox-staging-provenance.mts";
import { verifyNoStagingUsers } from "./crabbox-staging-users.mts";
import {
  selectSourceWitness,
  verifyCapsuleIndex,
  verifySourceWitness,
  type FrozenSource,
  type SourceWitness,
} from "./crabbox-staging-witness.mts";
import { hasUnjoinedWork } from "./lib/managed-child-process.mts";

const prefix = stagingPrefix;
const manifestName = "manifest.json";
const manifestLimit = 64 * 1024 * 1024;
const identitySchema = crabboxArtifactIdentitySchema;
const witnessSchema = z.strictObject({
  gitDir: z.string(),
  ref: z.string(),
  commit: z.string().regex(/^[a-f0-9]{40}$/u),
});
const operatorConfirmationSchema = z.strictObject({
  kind: z.literal("same-host-prior-boot"),
  receiptSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  receiptMtimeNs: z.string().regex(/^[1-9]\d*$/u),
  ownerPid: z.number().int().min(2),
  ownerDomain: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  confirmedAt: z.string().datetime(),
  current: processProvenanceSchema,
  syncRootIdentity: identitySchema,
  rootIdentity: identitySchema,
});
type OperatorConfirmation = z.infer<typeof operatorConfirmationSchema>;
const receiptSchema = z.strictObject({
  version: z.literal(2),
  id: z.uuid(),
  ownerPid: z.number().int().min(2),
  ownerDomain: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  ownerProvenance: processProvenanceSchema.optional(),
  operatorConfirmation: operatorConfirmationSchema.optional(),
  syncRootIdentity: identitySchema.optional(),
  repository: z.string(),
  repositoryIdentity: identitySchema.optional(),
  identityRecordedAtNs: z
    .string()
    .regex(/^[1-9]\d*$/u)
    .optional(),
  claims: claimNamespaceSchema.optional(),
  leases: z.array(z.string().min(1).max(512)).max(16).optional(),
  kind: z.enum(["capsule", "worktree"]),
  rootIdentity: identitySchema,
  payloadIdentity: identitySchema,
  durable: z.boolean(),
  users: z.enum(["none", "admitted", "settled"]),
  writerGeneration: z.uuid().optional(),
  state: z.enum(["preparing", "prepared", "admitted", "settled", "preserved", "removing"]),
  manifest: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  witness: witnessSchema.optional(),
  artifactManifest: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  mirror: z
    .strictObject({
      key: z.string().regex(/^[a-f0-9]{64}$/u),
      slotIdentity: identitySchema,
      idle: z.boolean(),
      disposing: z.literal(true).optional(),
      detached: z.literal(true).optional(),
      lastUsed: z.number().int().nonnegative(),
      payloadBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      database: z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .optional(),
    })
    .optional(),
  hold: z.enum(["artifacts", "claims", "writers", "registration"]).optional(),
});
type Receipt = z.infer<typeof receiptSchema>;
const disposalSchema = z.strictObject({
  version: z.literal(1),
  id: z.uuid(),
  key: z.string().regex(/^[a-f0-9]{64}$/u),
  slotIdentity: identitySchema,
  receipt: receiptSchema.optional(),
});
type Disposal = z.infer<typeof disposalSchema>;
type Identity = CrabboxArtifactIdentity;
const entrySchema = z.strictObject({
  path: z.string().min(1),
  kind: z.enum(["file", "symlink", "directory"]),
  mode: z.enum(["100644", "100755", "120000"]).optional(),
  blob: z
    .string()
    .regex(/^[a-f0-9]{40}$/u)
    .optional(),
});
type Entry = z.infer<typeof entrySchema>;
const sourceEntrySchema = z.strictObject({
  path: z.string().min(1),
  mode: z.enum(["100644", "100755", "120000"]),
  blob: z.string().regex(/^[a-f0-9]{40}$/u),
});
const manifestSchema = z.strictObject({
  source: z.strictObject({
    files: z.array(sourceEntrySchema),
    deleted: z.array(z.string()),
  }),
  entries: z.array(entrySchema),
  artifacts: crabboxArtifactEvidenceSchema.optional(),
});
type Manifest = z.infer<typeof manifestSchema>;

const identityDeadlines = new WeakMap<Identity, bigint>();
function sameIdentity(
  actual: Identity,
  expected: Identity,
  legacyBeforeNs = identityDeadlines.get(expected),
) {
  return sameDirectoryIdentity(actual, expected, legacyBeforeNs);
}

function assertIdentity(
  path: string,
  expected: Identity,
  legacyBeforeNs = identityDeadlines.get(expected),
) {
  upgradeDirectoryIdentity(path, expected, legacyBeforeNs);
}

function safeRelative(path: string) {
  return (
    !isAbsolute(path) &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function writeAtomic(root: string, name: string, bytes: string, durable = true) {
  const temporary = join(root, "." + name + "." + randomUUID());
  try {
    let fileDurable = false;
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, bytes);
      fileDurable = durable && syncFile(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, join(root, name));
    return fileDurable && syncDirectory(root);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function blob(path: string, symbolic: boolean) {
  if (symbolic) {
    const bytes = readlinkSync(path, { encoding: "buffer" });
    return createHash("sha1")
      .update("blob " + bytes.length + "\0")
      .update(bytes)
      .digest("hex");
  }
  return regularFileDigest(path, (size) => createHash("sha1").update("blob " + size + "\0"));
}

function regularFileDigest(path: string, initialize: (size: bigint) => Hash) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) {
      throw new Error("staging contains an unsupported file");
    }
    const hash = initialize(before.size);
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const count = readSync(fd, buffer);
      if (!count) {
        break;
      }
      hash.update(buffer.subarray(0, count));
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      throw new Error("staging content changed while reading");
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function artifactPath(path: string) {
  return (
    path === "source/.crabbox" ||
    ["source/.crabbox/runs", "source/.crabbox/captures"].some(
      (root) => path === root || path.startsWith(root + "/"),
    )
  );
}

function inventory(
  payload: string,
  known = new Map<string, Entry>(),
  preservedArtifacts = false,
  observeEntry?: (path: string, stat: Stats) => void,
): Entry[] {
  const entries: Entry[] = [];
  const walk = (directory: string, parent: string) => {
    for (const name of readdirSync(directory)) {
      const path = parent ? parent + "/" + name : name;
      if (preservedArtifacts && artifactPath(path) && path !== "source/.crabbox") {
        continue;
      }
      if (!safeRelative(path)) {
        throw new Error("staging contains an unsupported path");
      }
      const absolute = join(payload, path);
      const stat = lstatSync(absolute);
      observeEntry?.(path, stat);
      if (stat.isDirectory()) {
        if (!preservedArtifacts || path !== "source/.crabbox") {
          entries.push({ path, kind: "directory" });
        }
        walk(absolute, path);
      } else if (stat.isFile() || stat.isSymbolicLink()) {
        const symbolic = stat.isSymbolicLink();
        const mode = symbolic ? "120000" : stat.mode & 0o100 ? "100755" : "100644";
        const frozen = known.get(path);
        if (frozen && frozen.mode !== mode) {
          throw new Error("source mode changed before sealing: " + path);
        }
        entries.push({
          path,
          kind: symbolic ? "symlink" : "file",
          mode,
          blob: frozen?.blob ?? blob(absolute, symbolic),
        });
      } else {
        throw new Error("staging contains an unsupported file kind: " + path);
      }
    }
  };
  walk(payload, "");
  return entries.toSorted((a, b) => a.path.localeCompare(b.path));
}

function metadataTimestamp(stat: BigIntStats) {
  return stat.birthtimeNs > 0n && stat.birthtimeNs < stat.mtimeNs ? stat.birthtimeNs : stat.mtimeNs;
}

function receiptDeadline(receipt: Receipt) {
  return receipt.identityRecordedAtNs
    ? BigInt(receipt.identityRecordedAtNs)
    : identityDeadlines.get(receipt.rootIdentity);
}

function admitReceiptIdentities(root: string, receipt: Receipt, recordedAtNs: bigint) {
  const deadline = receiptDeadline(receipt) ?? recordedAtNs;
  for (const value of [
    receipt.rootIdentity,
    receipt.syncRootIdentity,
    receipt.payloadIdentity,
    receipt.repositoryIdentity,
    receipt.mirror?.slotIdentity,
    receipt.claims?.anchor,
  ]) {
    if (value) {
      identityDeadlines.set(value, deadline);
    }
  }
  if (lstatSync(root, { throwIfNoEntry: false })) {
    assertIdentity(root, receipt.rootIdentity);
    if (receipt.syncRootIdentity) {
      assertIdentity(dirname(root), receipt.syncRootIdentity);
    }
  }
  return receipt;
}

function upgradeReceiptIdentities(root: string, receipt: Receipt) {
  const deadline = receiptDeadline(receipt);
  receipt.identityRecordedAtNs ??= deadline?.toString();
  receipt.rootIdentity = upgradeDirectoryIdentity(root, receipt.rootIdentity, deadline);
  if (receipt.syncRootIdentity) {
    receipt.syncRootIdentity = upgradeDirectoryIdentity(
      dirname(root),
      receipt.syncRootIdentity,
      deadline,
    );
  }
  const payload = join(root, "payload");
  if (lstatSync(payload, { throwIfNoEntry: false })) {
    receipt.payloadIdentity = upgradeDirectoryIdentity(payload, receipt.payloadIdentity, deadline);
  }
  if (receipt.mirror && !receipt.mirror.detached) {
    receipt.mirror.slotIdentity = upgradeDirectoryIdentity(
      join(dirname(root), "mirrors", receipt.mirror.key),
      receipt.mirror.slotIdentity,
      deadline,
    );
  }
}

const receiptEvidence = new WeakMap<
  Receipt,
  { bytes: Buffer; mtimeNs: bigint; generation: string; sha256?: string }
>();
function receiptDigest(receipt: Receipt) {
  const evidence = receiptEvidence.get(receipt);
  if (!evidence) {
    return undefined;
  }
  return (evidence.sha256 ??= createHash("sha256").update(evidence.bytes).digest("hex"));
}
function receiptSignature(receipt: Receipt) {
  const evidence = receiptEvidence.get(receipt);
  return evidence ? receiptDigest(receipt) + ":" + evidence.generation : undefined;
}

function readReceipt(root: string) {
  identity(root);
  let receipt: Receipt;
  let recordedAtNs = 0n;
  let mtimeNs = 0n;
  let generation = "";
  let bytes: Buffer;
  try {
    bytes = readBounded(join(root, receiptName), headerLimit, (stat) => {
      recordedAtNs = metadataTimestamp(stat);
      mtimeNs = stat.mtimeNs;
      generation = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.mtimeNs}:${stat.ctimeNs}`;
    });
    receipt = receiptSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw new Error("staging receipt has unknown or invalid metadata");
  }
  if (basename(root) !== prefix + receipt.id) {
    throw new Error("staging generation does not match its directory");
  }
  receiptEvidence.set(receipt, { bytes, mtimeNs, generation });
  return admitReceiptIdentities(root, receipt, recordedAtNs);
}

function ownerAbsent(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function sameHost(left: ProcessProvenance, right: ProcessProvenance) {
  return (
    left.platform === right.platform &&
    left.hostId === right.hostId &&
    left.pidNamespace === right.pidNamespace
  );
}

function ownerState(
  receipt: Receipt,
  confirmation?: OperatorConfirmation,
): "absent" | "active" | "unknown" {
  const current = currentProcessProvenance();
  if (!current) {
    return "unknown";
  }
  const recorded = receipt.ownerProvenance;
  if (recorded) {
    if (
      !sameHost(recorded, current) ||
      (receipt.ownerDomain && receipt.ownerDomain !== processDomain(recorded))
    ) {
      return "unknown";
    }
    return recorded.bootId !== current.bootId || ownerAbsent(receipt.ownerPid)
      ? "absent"
      : "active";
  }
  if (
    confirmation &&
    sameHost(confirmation.current, current) &&
    confirmation.current.bootId === current.bootId &&
    confirmation.ownerPid === receipt.ownerPid &&
    confirmation.ownerDomain === receipt.ownerDomain
  ) {
    return "absent";
  }
  return receipt.ownerDomain === processDomain(current)
    ? ownerAbsent(receipt.ownerPid)
      ? "absent"
      : "active"
    : "unknown";
}

function confirmPriorBoot(
  root: string,
  receipt: Receipt,
  expectedDigest: string | undefined,
  dryRun: boolean,
): OperatorConfirmation {
  const current = currentProcessProvenance();
  const bootTime = currentBootTimeNs();
  const evidence = receiptEvidence.get(receipt);
  if (receipt.ownerProvenance || !current || !bootTime || !evidence) {
    throw new Error(
      "Legacy confirmation needs a legacy receipt and verified current host/boot provenance.",
    );
  }
  const digest = receiptDigest(receipt)!;
  if ((!dryRun && !expectedDigest) || (expectedDigest && expectedDigest !== digest)) {
    throw new Error(
      "Receipt digest changed or is missing; inspect this ID and confirm its exact --receipt-sha256.",
    );
  }
  if (
    receipt.ownerDomain === processDomain(current) ||
    (receipt.claims && receipt.claims.platform !== current.platform)
  ) {
    throw new Error("Legacy receipt does not establish a different boot on this platform.");
  }
  const prior = receipt.operatorConfirmation;
  if (prior) {
    if (
      !sameHost(prior.current, current) ||
      prior.ownerPid !== receipt.ownerPid ||
      prior.ownerDomain !== receipt.ownerDomain
    ) {
      throw new Error("Previous confirmation belongs to another host, namespace, or producer.");
    }
    assertIdentity(root, prior.rootIdentity);
    assertIdentity(dirname(root), prior.syncRootIdentity);
  }
  const retainedTime =
    prior &&
    sameHost(prior.current, current) &&
    prior.ownerPid === receipt.ownerPid &&
    prior.ownerDomain === receipt.ownerDomain
      ? BigInt(prior.receiptMtimeNs)
      : evidence.mtimeNs;
  if (retainedTime <= 0n || retainedTime >= bootTime) {
    throw new Error(
      "Legacy receipt mtime must predate the current boot; a different opaque domain alone is insufficient.",
    );
  }
  const syncRootIdentity = identity(dirname(root));
  const rootIdentity = upgradeDirectoryIdentity(
    root,
    receipt.rootIdentity,
    receiptDeadline(receipt),
  );
  if (
    !syncRootIdentity.stable?.volume.startsWith("uuid:") ||
    rootIdentity.stable?.volume !== syncRootIdentity.stable.volume
  ) {
    throw new Error(
      "Legacy confirmation requires matching UUID-backed sync-root and staging volumes.",
    );
  }
  if (receipt.syncRootIdentity) {
    assertIdentity(dirname(root), receipt.syncRootIdentity);
  }
  const payload = join(root, "payload");
  if (lstatSync(payload, { throwIfNoEntry: false })) {
    const observed = upgradeDirectoryIdentity(
      payload,
      receipt.payloadIdentity,
      receiptDeadline(receipt),
    );
    if (observed.stable?.volume !== syncRootIdentity.stable.volume) {
      throw new Error("Legacy payload volume does not match its sync root.");
    }
  } else if (receipt.state !== "removing") {
    throw new Error("Legacy payload is missing before recorded removal.");
  }
  return {
    kind: "same-host-prior-boot",
    receiptSha256: digest,
    receiptMtimeNs: String(retainedTime),
    ownerPid: receipt.ownerPid,
    ownerDomain: receipt.ownerDomain,
    confirmedAt: new Date().toISOString(),
    current,
    syncRootIdentity,
    rootIdentity,
  };
}

export type StagingHandle = {
  recorded: boolean;
  root: string;
  payload: string;
  prepared: (
    source: FrozenSource,
    witness?: SourceWitness,
    observeEntry?: (path: string, stat: Stats) => void,
  ) => void;
  admitted: (claims?: ClaimNamespace, leases?: string[], writerGeneration?: string) => void;
  settled: (leases?: string[]) => void;
  preserved: (artifacts: CrabboxArtifactEvidence) => void;
  hold: (reason: NonNullable<Receipt["hold"]>) => void;
  dispose: () => void;
};

export function createStaging(
  syncRoot: string,
  repository: string,
  kind: Receipt["kind"] = "capsule",
): StagingHandle {
  const id = randomUUID();
  mkdirSync(syncRoot, { recursive: true });
  const root = join(realpathSync(syncRoot), prefix + id);
  mkdirSync(root, { mode: 0o700 });
  const recorded = canRecordStaging(root, repository);
  const payload = join(root, "payload");
  let receipt: Receipt;
  try {
    mkdirSync(payload, { mode: 0o700 });
    receipt = {
      version: 2,
      id,
      ownerPid: process.pid,
      ownerProvenance: recorded ? currentProcessProvenance() : undefined,
      syncRootIdentity: identity(dirname(root)),
      repository: realpathSync(repository),
      repositoryIdentity: identity(realpathSync(repository)),
      kind,
      rootIdentity: identity(root),
      payloadIdentity: identity(payload),
      durable: recorded && syncDirectory(root) && syncDirectory(dirname(root)),
      users: "none",
      state: "preparing",
    };
    if (
      recorded &&
      !writeAtomic(root, receiptName, JSON.stringify(receipt) + "\n", receipt.durable) &&
      receipt.durable
    ) {
      receipt.durable = false;
      writeAtomic(root, receiptName, JSON.stringify(receipt) + "\n", false);
    }
  } catch (error) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Staging preparation failed; allocation retained at " + root,
        { cause: cleanupError },
      );
    }
    throw error;
  }
  return stagingHandle(root, receipt, recorded);
}

function stagingHandle(root: string, initialReceipt: Receipt, recorded: boolean): StagingHandle {
  let receipt = initialReceipt;
  const payload = join(root, "payload");
  const update = (fields: Partial<Receipt>) => {
    assertIdentity(root, receipt.rootIdentity);
    receipt = { ...receipt, ...fields };
    if (!recorded) {
      return;
    }
    upgradeReceiptIdentities(root, receipt);
    receipt = receiptSchema.parse(receipt);
    if (
      !writeAtomic(root, receiptName, JSON.stringify(receipt) + "\n", receipt.durable) &&
      receipt.durable
    ) {
      receipt.durable = false;
      writeAtomic(root, receiptName, JSON.stringify(receipt) + "\n", false);
    }
  };
  let disposed = false;
  return {
    recorded,
    root,
    payload,
    prepared(source, witness, observeEntry) {
      if (!recorded) {
        return;
      }
      const known = new Map<string, Entry>(
        source.files.map((entry) => [
          "source/" + entry.path,
          {
            ...entry,
            path: "source/" + entry.path,
            kind: entry.mode === "120000" ? "symlink" : "file",
          },
        ]),
      );
      let payloadBytes = 0;
      const manifest: Manifest = {
        source,
        entries: inventory(payload, known, false, (path, stat) => {
          if (!stat.isDirectory()) {
            payloadBytes += stat.size;
          }
          observeEntry?.(path, stat);
        }),
      };
      const bytes = JSON.stringify(manifest) + "\n";
      if (Buffer.byteLength(bytes) > manifestLimit) {
        throw new Error("staging manifest exceeds the recovery metadata limit");
      }
      const durable = writeAtomic(root, manifestName, bytes, receipt.durable);
      let claims: ClaimNamespace | undefined;
      try {
        claims = captureClaimNamespace(join(payload, "source"));
      } catch {}
      update({
        durable,
        claims,
        state: "prepared",
        manifest: createHash("sha256").update(bytes).digest("hex"),
        witness,
        ...(receipt.mirror ? { mirror: { ...receipt.mirror, payloadBytes } } : {}),
      });
    },
    admitted: (claims, leases, writerGeneration) =>
      update({ state: "admitted", users: "admitted", claims, leases, writerGeneration }),
    settled: (leases) =>
      update({ state: "settled", users: "settled", leases: leases ?? receipt.leases }),
    preserved(artifacts) {
      if (!recorded) {
        return;
      }
      assertIdentity(root, receipt.rootIdentity);
      const saved = writeArtifactRecord(root, artifacts, receipt.durable);
      update({
        state: receipt.users === "settled" ? "preserved" : receipt.state,
        durable: saved.durable && receipt.durable && artifacts.durable,
        artifactManifest: saved.digest,
      });
    },
    hold: (hold) => update({ hold: receipt.hold === "writers" ? "writers" : hold }),
    dispose() {
      if (disposed) {
        return;
      }
      update({ state: "removing" });
      assertIdentity(payload, receipt.payloadIdentity);
      rmSync(payload, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
      disposed = true;
    },
  };
}

const mirrorLimit = 32;
const mirrorDatabase = "mirror.sqlite";

function privateMirrorDirectory(path: string) {
  const stat = lstatSync(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  ) {
    throw new Error("source mirror directory is not private: " + path);
  }
  return identity(path);
}

function mirrorLock(path: string, waitForAllocation = false) {
  const parent = dirname(path);
  const parentIdentity = privateMirrorDirectory(parent);
  try {
    closeSync(
      openSync(
        path,
        constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
        0o600,
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  const captured = lstatSync(path, { bigint: true });
  if (
    !captured.isFile() ||
    captured.isSymbolicLink() ||
    captured.nlink !== 1n ||
    captured.size !== 0n ||
    (captured.mode & 0o077n) !== 0n ||
    (process.getuid && captured.uid !== BigInt(process.getuid()))
  ) {
    throw new Error("source mirror lock is not a private empty regular database");
  }
  let released = false;
  const assertOwned = () => {
    assertIdentity(parent, parentIdentity);
    const current = lstatSync(path, { bigint: true });
    if (
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.nlink !== 1n ||
      current.dev !== captured.dev ||
      current.ino !== captured.ino ||
      current.mode !== captured.mode ||
      current.size !== 0n
    ) {
      throw new Error("source mirror lock ownership changed");
    }
  };
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(path, { timeout: 0 });
    try {
      database.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
    } catch (error) {
      if (!waitForAllocation || !sqliteBusy(error)) {
        throw error;
      }
      console.error("[crabbox] waiting for source mirror allocation...");
      const deadline = performance.now() + 120_000;
      database.exec("PRAGMA busy_timeout=120000");
      database.exec("PRAGMA journal_mode=MEMORY");
      const remaining = Math.max(0, Math.ceil(deadline - performance.now()));
      database.exec(`PRAGMA busy_timeout=${remaining}`);
      database.exec("BEGIN EXCLUSIVE");
    }
    assertOwned();
  } catch (error) {
    database?.close();
    if (sqliteBusy(error)) {
      return undefined;
    }
    throw error;
  }
  const connection = database;
  const release = () => {
    if (released) {
      return;
    }
    connection.exec("ROLLBACK");
    connection.close();
    released = true;
  };
  const remove = () => {
    if (!released) {
      throw new Error("cannot remove an active source mirror lock");
    }
    assertOwned();
    rmSync(path);
  };
  return Object.assign(release, { assertOwned, remove });
}

function sqliteBusy(error: unknown) {
  return typeof error === "object" && error !== null && "errcode" in error && error.errcode === 5;
}

function mirrorSlot(syncRoot: string, key: string, expectedId?: string) {
  const slot = join(syncRoot, "mirrors", key);
  const slotIdentity = privateMirrorDirectory(slot);
  if (readdirSync(slot).some((name) => name !== "stage" && name !== "lock")) {
    throw new Error("source mirror slot has unknown metadata");
  }
  const id = lstatSync(join(slot, "stage"), { throwIfNoEntry: false })
    ? readBounded(join(slot, "stage"), 128).toString("utf8").trim()
    : expectedId;
  if (!id || !z.uuid().safeParse(id).success) {
    throw new Error("source mirror slot has an invalid staging identity");
  }
  const root = join(syncRoot, prefix + id);
  const { receipt, disposal } = readMirrorState(syncRoot, id);
  if (
    receipt &&
    (receipt.mirror?.key !== key || !sameIdentity(slotIdentity, receipt.mirror.slotIdentity))
  ) {
    throw new Error("source mirror staging ownership does not match its slot");
  }
  return { slot, slotIdentity, root, receipt, disposal, id };
}

function holdsMirrorSlot(syncRoot: string, receipt: Receipt) {
  if (!receipt.mirror) {
    return false;
  }
  const stage = join(syncRoot, "mirrors", receipt.mirror.key, "stage");
  return (
    !receipt.mirror.detached ||
    Boolean(
      lstatSync(stage, { throwIfNoEntry: false }) &&
      readBounded(stage, 128).toString("utf8").trim() === receipt.id,
    )
  );
}

function idleMirror(receipt: Receipt) {
  return Boolean(
    receipt.mirror?.idle &&
    !receipt.mirror.detached &&
    receipt.durable &&
    receipt.manifest &&
    !receipt.hold &&
    ((receipt.users === "none" && receipt.state === "prepared") ||
      (receipt.users === "settled" && receipt.state === "preserved")),
  );
}

function saveMirrorReceipt(root: string, receipt: Receipt) {
  upgradeReceiptIdentities(root, receipt);
  if (!writeAtomic(root, receiptName, JSON.stringify(receipt) + "\n")) {
    writeAtomic(
      root,
      receiptName,
      JSON.stringify({
        ...receipt,
        durable: false,
        mirror: receipt.mirror ? { ...receipt.mirror, idle: false } : undefined,
      }) + "\n",
      false,
    );
    throw new Error("source mirror ownership could not be recorded durably");
  }
}

function databaseDigest(root: string, witness?: SourceWitness) {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    if (lstatSync(join(root, mirrorDatabase + suffix), { throwIfNoEntry: false })) {
      throw new Error("source mirror database has unsettled journal state");
    }
  }
  return regularFileDigest(join(root, mirrorDatabase), () =>
    createHash("sha256").update(JSON.stringify(witness ?? null) + "\0"),
  );
}

function disposalPath(syncRoot: string, id: string) {
  return join(syncRoot, prefix + "disposal-" + id);
}

function readDisposal(syncRoot: string, id: string) {
  const path = disposalPath(syncRoot, id);
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  ) {
    throw new Error("source mirror disposal record is not private");
  }
  let recordedAtNs = 0n;
  const record = disposalSchema.parse(
    JSON.parse(
      readBounded(path, headerLimit, (metadata) => {
        recordedAtNs = metadataTimestamp(metadata);
      }).toString("utf8"),
    ),
  );
  const receipt = record.receipt;
  if (
    record.id !== id ||
    (receipt &&
      (receipt.id !== id ||
        !receipt.mirror?.disposing ||
        !idleMirror(receipt) ||
        receipt.mirror.key !== record.key ||
        !sameIdentity(receipt.mirror.slotIdentity, record.slotIdentity)))
  ) {
    throw new Error("source mirror disposal record has invalid ownership");
  }
  const root = join(syncRoot, prefix + id);
  if (receipt) {
    if (lstatSync(join(root, receiptName), { throwIfNoEntry: false })) {
      readBounded(join(root, receiptName), headerLimit, (metadata) => {
        recordedAtNs = metadataTimestamp(metadata);
      });
    }
    admitReceiptIdentities(root, receipt, recordedAtNs);
  }
  identityDeadlines.set(record.slotIdentity, recordedAtNs);
  return record;
}

function readMirrorState(syncRoot: string, id: string) {
  const root = join(syncRoot, prefix + id);
  const record = lstatSync(disposalPath(syncRoot, id), { throwIfNoEntry: false })
    ? readDisposal(syncRoot, id)
    : undefined;
  const present = lstatSync(root, { throwIfNoEntry: false });
  if (record && present) {
    if (!record.receipt) {
      throw new Error("source mirror root appeared after empty-slot disposal was recorded");
    }
    assertIdentity(root, record.receipt.rootIdentity);
  }
  if (lstatSync(join(root, receiptName), { throwIfNoEntry: false })) {
    const receipt = readReceipt(root);
    if (record && JSON.stringify(record.receipt) !== JSON.stringify(receipt)) {
      throw new Error("source mirror disposal record does not match its receipt");
    }
    return { receipt, disposal: record };
  }
  if (record) {
    if (present && readdirSync(root).length) {
      throw new Error("source mirror lost its receipt before payload disposal completed");
    }
    return { receipt: record.receipt, disposal: record };
  }
  return { receipt: present ? readReceipt(root) : undefined, disposal: undefined };
}

function saveDisposal(syncRoot: string, input: Disposal) {
  const record = disposalSchema.parse(input);
  const path = disposalPath(syncRoot, record.id);
  if (lstatSync(path, { throwIfNoEntry: false })) {
    if (JSON.stringify(readDisposal(syncRoot, record.id)) !== JSON.stringify(record)) {
      throw new Error("source mirror disposal record changed");
    }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!syncFile(fd) || !syncDirectory(syncRoot)) {
        throw new Error("source mirror disposal record durability is unavailable");
      }
    } finally {
      closeSync(fd);
    }
  } else if (!writeAtomic(syncRoot, basename(path), JSON.stringify(record) + "\n")) {
    throw new Error("source mirror disposal record could not be recorded durably");
  }
  return record;
}

function removeDisposal(syncRoot: string, expected: Disposal) {
  if (JSON.stringify(readDisposal(syncRoot, expected.id)) !== JSON.stringify(expected)) {
    throw new Error("source mirror disposal record changed");
  }
  if (!syncDirectory(join(syncRoot, "mirrors")) || !syncDirectory(syncRoot)) {
    throw new Error("source mirror namespace removal could not be recorded durably");
  }
  rmSync(disposalPath(syncRoot, expected.id));
}

function claimIdleMirror(syncRoot: string, key: string, expectedId?: string) {
  const slot = join(syncRoot, "mirrors", key);
  privateMirrorDirectory(slot);
  if (
    !lstatSync(join(slot, "stage"), { throwIfNoEntry: false }) ||
    !lstatSync(join(slot, "lock"), { throwIfNoEntry: false })
  ) {
    if (!expectedId) {
      return undefined;
    }
    const disposal = readDisposal(syncRoot, expectedId);
    assertIdentity(slot, disposal.slotIdentity);
    if (
      disposal.key !== key ||
      lstatSync(join(syncRoot, prefix + expectedId), { throwIfNoEntry: false }) ||
      readdirSync(slot).some((name) => name !== "lock")
    ) {
      throw new Error("source mirror terminal disposal ownership changed");
    }
  }
  const release = mirrorLock(join(slot, "lock"));
  if (!release) {
    return undefined;
  }
  try {
    const current = mirrorSlot(syncRoot, key, expectedId);
    if (
      (expectedId && current.id !== expectedId) ||
      (current.receipt && !idleMirror(current.receipt))
    ) {
      release();
      return undefined;
    }
    let disposal: Disposal | undefined;
    return {
      release,
      removePayload() {
        if (lstatSync(join(current.root, "recovery.lock"), { throwIfNoEntry: false })) {
          throw new Error(
            "Another or interrupted recovery owns this copy; its recovery lock must remain protected.",
          );
        }
        if (!current.receipt) {
          if (lstatSync(current.root, { throwIfNoEntry: false })) {
            throw new Error("source mirror root appeared before empty-slot disposal");
          }
          disposal = saveDisposal(
            syncRoot,
            current.disposal ?? {
              version: 1,
              id: current.id,
              key,
              slotIdentity: current.slotIdentity,
            },
          );
          return;
        }
        let receipt = current.receipt;
        if (
          JSON.stringify(readMirrorState(syncRoot, current.id).receipt) !== JSON.stringify(receipt)
        ) {
          throw new Error("source mirror disposal ownership changed");
        }
        if (!lstatSync(join(current.root, receiptName), { throwIfNoEntry: false })) {
          disposal = saveDisposal(syncRoot, readDisposal(syncRoot, current.id));
          return;
        }
        const { generations } = recoveryMetadata(
          current.root,
          join(current.root, "payload", "source"),
        );
        const payload = join(current.root, "payload");
        if (!receipt.mirror?.disposing || lstatSync(payload, { throwIfNoEntry: false })) {
          assertIdentity(payload, receipt.payloadIdentity);
        }
        if (!receipt.mirror?.disposing || !current.disposal) {
          receipt = receiptSchema.parse({
            ...receipt,
            identityRecordedAtNs: receiptDeadline(receipt)?.toString(),
            mirror: { ...receipt.mirror!, disposing: true },
          });
          saveMirrorReceipt(current.root, receipt);
        }
        disposal = saveDisposal(
          syncRoot,
          current.disposal ?? {
            version: 1,
            id: current.id,
            key,
            slotIdentity: current.slotIdentity,
            receipt,
          },
        );
        release.assertOwned();
        assertIdentity(current.root, receipt.rootIdentity);
        for (const name of generations) {
          rmSync(join(current.root, name));
        }
        if (generations.length && !syncDirectory(current.root)) {
          throw new Error("source mirror metadata removal could not be recorded durably");
        }
        rmSync(payload, { recursive: true, force: true });
        for (const name of [
          manifestName,
          mirrorDatabase,
          `${mirrorDatabase}-journal`,
          `${mirrorDatabase}-wal`,
          `${mirrorDatabase}-shm`,
        ]) {
          rmSync(join(current.root, name), { force: true });
        }
      },
      removeSlot() {
        release.assertOwned();
        if (
          !disposal ||
          JSON.stringify(readDisposal(syncRoot, current.id)) !== JSON.stringify(disposal)
        ) {
          throw new Error("source mirror disposal record changed before namespace removal");
        }
        const latest = mirrorSlot(syncRoot, key, current.id);
        if (latest.id !== current.id || !sameIdentity(latest.slotIdentity, current.slotIdentity)) {
          throw new Error("source mirror slot changed during disposal");
        }
        if (latest.receipt) {
          if (JSON.stringify(latest.receipt) !== JSON.stringify(disposal.receipt)) {
            throw new Error("source mirror disposal was not recorded");
          }
          if (lstatSync(current.root, { throwIfNoEntry: false })) {
            assertIdentity(current.root, latest.receipt.rootIdentity);
            if (readdirSync(current.root).some((name) => name !== receiptName)) {
              throw new Error("source mirror disposal has remaining metadata");
            }
            rmSync(join(current.root, receiptName), { force: true });
            rmdirSync(current.root);
          }
        } else if (lstatSync(current.root, { throwIfNoEntry: false })) {
          throw new Error("source mirror root appeared during empty-slot disposal");
        }
        if (!syncDirectory(syncRoot)) {
          throw new Error("source mirror root removal could not be recorded durably");
        }
        assertIdentity(slot, current.slotIdentity);
        rmSync(join(slot, "stage"), { force: true });
        if (!syncDirectory(slot)) {
          throw new Error("source mirror slot handoff removal could not be recorded durably");
        }
        release();
        release.remove();
        rmdirSync(slot);
        removeDisposal(syncRoot, disposal);
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

function allocateMirrorSlot(syncRoot: string, key: string) {
  const mirrors = join(syncRoot, "mirrors");
  const slot = join(mirrors, key);
  const allocation = mirrorLock(join(mirrors, ".allocation.lock"), true);
  if (!allocation) {
    console.error("[crabbox] source mirror allocation is busy; using a fresh capsule");
    return undefined;
  }
  try {
    let createdSlot = false;
    if (!lstatSync(slot, { throwIfNoEntry: false })) {
      if (
        readdirSync(mirrors).filter((name) => name !== ".allocation.lock").length >= mirrorLimit
      ) {
        console.error(
          "[crabbox] source mirror limit reached; protected copies retained, using a fresh capsule",
        );
        return undefined;
      }
      mkdirSync(slot, { mode: 0o700 });
      createdSlot = true;
    }
    const slotIdentity = privateMirrorDirectory(slot);
    const release = mirrorLock(join(slot, "lock"));
    if (!release) {
      console.error(
        "[crabbox] source mirror is in use or has an unresolved owner; using a fresh capsule",
      );
      return undefined;
    }
    return { slot, slotIdentity, createdSlot, release };
  } finally {
    allocation();
  }
}

function deadMirrorSlot(syncRoot: string, key: string) {
  const slot = join(syncRoot, "mirrors", key);
  if (!lstatSync(join(slot, "stage"), { throwIfNoEntry: false })) {
    return undefined;
  }
  const { root, slotIdentity, receipt, disposal } = mirrorSlot(syncRoot, key);
  return receipt?.mirror &&
    !disposal &&
    !receipt.mirror.disposing &&
    !idleMirror(receipt) &&
    ownerState(receipt) === "absent" &&
    !lstatSync(join(root, "recovery.lock"), { throwIfNoEntry: false })
    ? { slot, slotIdentity, root, receipt, mirror: receipt.mirror }
    : undefined;
}

function releaseDeadMirrorSlot(syncRoot: string, key: string) {
  if (!deadMirrorSlot(syncRoot, key)) {
    return false;
  }
  const release = mirrorLock(join(syncRoot, "mirrors", key, "lock"));
  if (!release) {
    return false;
  }
  let allocation: ReturnType<typeof mirrorLock>;
  try {
    const dead = deadMirrorSlot(syncRoot, key);
    if (!dead) {
      return false;
    }
    const { slot, slotIdentity, root, receipt, mirror } = dead;
    const detached: Receipt = {
      ...receipt,
      identityRecordedAtNs: receiptDeadline(receipt)?.toString(),
      mirror: { ...mirror, detached: true },
    };
    const bytes = JSON.stringify(receiptSchema.parse(detached)) + "\n";
    if (Buffer.byteLength(bytes) > headerLimit) {
      return false;
    }
    const temporary = "." + receiptName + ".";
    for (const name of readdirSync(root)) {
      if (name.startsWith(temporary) && z.uuid().safeParse(name.slice(temporary.length)).success) {
        rmSync(join(root, name));
      }
    }
    if (!writeAtomic(root, receiptName, bytes)) {
      return false;
    }
    allocation = mirrorLock(join(syncRoot, "mirrors", ".allocation.lock"));
    if (!allocation) {
      return false;
    }
    release.assertOwned();
    assertIdentity(slot, slotIdentity);
    const released = mkdtempSync(join(syncRoot, ".released-mirror-slot-"));
    renameSync(slot, join(released, "slot"));
    release();
    rmSync(released, { recursive: true, force: true });
    return true;
  } finally {
    release();
    allocation?.();
  }
}

function releaseDeadMirrorSlots(syncRoot: string, deadline: number, signal?: AbortSignal) {
  let released = 0;
  for (const key of readdirSync(join(syncRoot, "mirrors"))) {
    if (signal?.aborted || performance.now() >= deadline) {
      break;
    }
    if (!/^[a-f0-9]{64}$/u.test(key)) {
      continue;
    }
    try {
      released += Number(releaseDeadMirrorSlot(syncRoot, key));
    } catch {}
  }
  if (released) {
    console.error(
      `[crabbox] freed ${released} source mirror slots held by stopped commands; their copies are retained for recovery`,
    );
  }
}

function missingMirrorRepository(repository: string) {
  if (!isAbsolute(repository) || resolve(repository) !== repository) {
    return false;
  }
  for (let path = repository; ; path = dirname(path)) {
    try {
      const stat = lstatSync(path);
      return path !== repository && stat.isDirectory() && realpathSync(path) === path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) {
        return false;
      }
    }
  }
}

export async function trimMirrorStaging(
  syncRootInput: string,
  repository: string,
  options: { minimumFreeBytes: number; signal?: AbortSignal; reserveSlot?: boolean },
) {
  const { minimumFreeBytes, signal, reserveSlot } = options;
  signal?.throwIfAborted();
  const report = { removed: 0, retained: 0, unknownBytes: 0 };
  try {
    const syncRoot = realpathSync(syncRootInput);
    const mirrors = join(syncRoot, "mirrors");
    if (!lstatSync(mirrors, { throwIfNoEntry: false })) {
      return report;
    }
    privateMirrorDirectory(mirrors);
    const requested = createHash("sha256").update(realpathSync(repository)).digest("hex");
    const deadline = performance.now() + 5_000;
    releaseDeadMirrorSlots(syncRoot, deadline, signal);
    const slots = readdirSync(mirrors).filter((name) => name !== ".allocation.lock");
    const candidates = slots
      .flatMap((key) => {
        try {
          if (performance.now() >= deadline || !/^[a-f0-9]{64}$/u.test(key)) {
            return [];
          }
          const current = mirrorSlot(syncRoot, key);
          const receipt = current.receipt;
          if (
            current.disposal ||
            lstatSync(join(current.root, "recovery.lock"), { throwIfNoEntry: false }) ||
            (receipt &&
              (!idleMirror(receipt) ||
                receipt.mirror?.disposing ||
                !isAbsolute(receipt.repository) ||
                resolve(receipt.repository) !== receipt.repository ||
                createHash("sha256").update(receipt.repository).digest("hex") !== key))
          ) {
            return [];
          }
          if (receipt && receipt.mirror?.payloadBytes === undefined) {
            report.unknownBytes++;
          }
          return [
            {
              key,
              id: current.id,
              digest: receipt ? receiptDigest(receipt) : undefined,
              bytes: receipt?.mirror?.payloadBytes ?? 0,
              lastUsed: receipt?.mirror?.lastUsed ?? Date.now(),
              missing: receipt ? missingMirrorRepository(receipt.repository) : false,
            },
          ];
        } catch {
          return [];
        }
      })
      .toSorted(
        (a, b) =>
          Number(b.missing) - Number(a.missing) ||
          Number(a.key === requested) - Number(b.key === requested) ||
          a.lastUsed - b.lastUsed,
      );
    let idleBytes = candidates.reduce((total, entry) => total + entry.bytes, 0);
    let slotCount = slots.length;
    let stats = statfsSync(syncRoot);
    for (const candidate of candidates) {
      if (signal?.aborted || performance.now() >= deadline || report.removed >= 4) {
        break;
      }
      const pressure =
        idleBytes > 8 * 1024 ** 3 ||
        stats.bavail * stats.bsize < minimumFreeBytes ||
        (reserveSlot && slotCount >= mirrorLimit && !slots.includes(requested));
      if (
        !candidate.missing &&
        Date.now() - candidate.lastUsed < 24 * 60 * 60 * 1000 &&
        !pressure
      ) {
        continue;
      }
      const result = await recoverStaging(syncRoot, candidate.id, {
        binary: "",
        cwd: repository,
        signal,
        foreground: { key: candidate.key, digest: candidate.digest, missing: candidate.missing },
      });
      if (result.recovered) {
        report.removed++;
        idleBytes -= candidate.bytes;
        slotCount--;
        stats = statfsSync(syncRoot);
      } else {
        report.retained++;
        console.error("[crabbox] source mirror retained: " + result.reason);
        if ("unjoined" in result && result.unjoined) {
          break;
        }
      }
    }
    if (report.removed || report.unknownBytes) {
      console.error(
        `[crabbox] source mirror cleanup: removed ${report.removed}; ${report.unknownBytes} idle copies had unknown size before cleanup`,
      );
    }
  } catch (error) {
    console.error(
      "[crabbox] source mirror cleanup unavailable; copies retained: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  signal?.throwIfAborted();
  return report;
}

type MirrorStagingHandle = {
  staging: StagingHandle;
  reused: boolean;
  finish: () => void;
  discard: () => void;
};

export function createMirrorStaging(
  syncRootInput: string,
  repositoryInput: string,
): MirrorStagingHandle | undefined {
  let release: ReturnType<typeof mirrorLock>;
  try {
    if (!processDomain()) {
      console.error(
        "[crabbox] source mirror process ownership is unavailable; using a fresh capsule",
      );
      return undefined;
    }
    mkdirSync(syncRootInput, { recursive: true });
    const syncRoot = realpathSync(syncRootInput);
    const repository = realpathSync(repositoryInput);
    if (!canRecordStaging(join(syncRoot, prefix + "mirror"), repository)) {
      return undefined;
    }
    if (!syncDirectory(syncRoot)) {
      console.error(
        "[crabbox] durable source mirror ownership is unavailable; using a fresh capsule",
      );
      return undefined;
    }
    const mirrors = join(syncRoot, "mirrors");
    mkdirSync(mirrors, { recursive: true, mode: 0o700 });
    privateMirrorDirectory(mirrors);
    const key = createHash("sha256").update(repository).digest("hex");
    const allocated = allocateMirrorSlot(syncRoot, key);
    if (!allocated) {
      return undefined;
    }
    const { slot, slotIdentity, createdSlot } = allocated;
    release = allocated.release;
    let receipt: Receipt | undefined;
    let root: string | undefined;
    if (!createdSlot && !lstatSync(join(slot, "stage"), { throwIfNoEntry: false })) {
      throw new Error("source mirror slot has no recorded staging owner");
    }
    if (lstatSync(join(slot, "stage"), { throwIfNoEntry: false })) {
      const previous = mirrorSlot(syncRoot, key);
      receipt = previous.receipt;
      root = previous.root;
      if (
        previous.disposal ||
        lstatSync(join(previous.root, "recovery.lock"), { throwIfNoEntry: false }) ||
        (receipt && (!idleMirror(receipt) || receipt.mirror?.disposing))
      ) {
        console.error(
          "[crabbox] source mirror has no completed idle handoff; using a fresh capsule",
        );
        return undefined;
      }
      if (receipt) {
        recoveryMetadata(root, join(root, "payload", "source"));
        let intact = false;
        try {
          intact =
            Boolean(receipt.mirror?.database) &&
            databaseDigest(root, receipt.witness) === receipt.mirror?.database;
        } catch {}
        if (!intact) {
          assertIdentity(root, receipt.rootIdentity);
          rmSync(root, { recursive: true, force: true });
          receipt = undefined;
          console.error("[crabbox] source mirror metadata changed or disappeared; rebuilding cold");
        }
      }
    }
    const reused = Boolean(receipt);
    if (!receipt) {
      const fresh = createStaging(syncRoot, repository);
      if (!fresh.recorded) {
        fresh.dispose();
        return undefined;
      }
      root = fresh.root;
      receipt = readReceipt(root);
    }
    if (!root || !canRecordStaging(root, repository)) {
      return undefined;
    }
    assertIdentity(join(root, "payload"), receipt.payloadIdentity);
    const { generations } = recoveryMetadata(root, join(root, "payload", "source"));
    const adopted: Receipt = {
      ...receipt,
      ownerPid: process.pid,
      ownerDomain: undefined,
      ownerProvenance: currentProcessProvenance(),
      operatorConfirmation: undefined,
      syncRootIdentity: identity(syncRoot),
      repository,
      repositoryIdentity: identity(repository),
      state: "preparing",
      users: "none",
      writerGeneration: undefined,
      claims: undefined,
      leases: undefined,
      witness: undefined,
      artifactManifest: undefined,
      mirror: { key, slotIdentity, idle: false, lastUsed: Date.now() },
    };
    saveMirrorReceipt(root, adopted);
    if (!writeAtomic(slot, "stage", adopted.id + "\n")) {
      throw new Error("source mirror slot could not be recorded durably");
    }
    for (const name of generations) {
      rmSync(join(root, name));
    }
    const staging = stagingHandle(root, adopted, true);
    const unlock = release;
    release = undefined;
    let finished = false;
    const abandon = () => {
      if (!finished) {
        unlock();
        finished = true;
      }
    };
    const ownedReceipt = () => {
      const current = mirrorSlot(syncRoot, key);
      if (
        current.root !== root ||
        current.receipt?.ownerPid !== process.pid ||
        current.receipt.mirror?.idle ||
        current.receipt.id !== adopted.id
      ) {
        throw new Error("source mirror ownership changed during its command");
      }
      return current.receipt;
    };
    return {
      staging,
      reused,
      finish() {
        if (finished) {
          return;
        }
        try {
          const current = ownedReceipt();
          const idle = {
            ...current,
            mirror: { ...current.mirror!, idle: true, lastUsed: Date.now() },
          };
          if (idleMirror(idle)) {
            const source = join(staging.payload, "source");
            const outputs = join(source, ".crabbox");
            if (lstatSync(outputs, { throwIfNoEntry: false })) {
              try {
                const outputIdentity = identity(outputs);
                if (!current.artifactManifest) {
                  throw new Error("source mirror output preservation was not recorded");
                }
                const artifacts = readArtifactRecord(staging.root, current.artifactManifest);
                verifyPreservedCrabboxArtifacts(source, artifacts);
                unlock.assertOwned();
                assertIdentity(outputs, outputIdentity);
                if (readdirSync(outputs).some((name) => name !== "runs" && name !== "captures")) {
                  staging.dispose();
                  return;
                }
                idle.mirror.database = databaseDigest(staging.root, current.witness);
                for (const name of ["runs", "captures"]) {
                  rmSync(join(outputs, name), { recursive: true, force: true });
                }
                rmdirSync(outputs);
              } catch (error) {
                staging.hold("artifacts");
                throw error;
              }
            } else {
              idle.mirror.database = databaseDigest(staging.root, current.witness);
            }
            saveMirrorReceipt(staging.root, idle);
          }
        } finally {
          abandon();
        }
      },
      discard() {
        if (finished) {
          return;
        }
        try {
          const current = ownedReceipt();
          if (
            current.users !== "none" ||
            current.hold ||
            !["preparing", "prepared"].includes(current.state)
          ) {
            throw new Error(
              "source mirror has admitted or unverified users; retained for recovery",
            );
          }
          staging.dispose();
        } finally {
          abandon();
        }
      },
    };
  } catch (error) {
    console.error(
      "[crabbox] source mirror unavailable; retained for inspection, using a fresh capsule: " +
        (error instanceof Error ? error.message : String(error)),
    );
    return undefined;
  } finally {
    release?.();
  }
}

function readManifest(root: string, receipt: Receipt): Manifest {
  const bytes = readBounded(join(root, manifestName), manifestLimit);
  if (createHash("sha256").update(bytes).digest("hex") !== receipt.manifest) {
    throw new Error("staging manifest does not match its receipt");
  }
  try {
    return manifestSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw new Error("staging manifest has unknown or invalid metadata");
  }
}

function writeArtifactRecord(root: string, artifacts: CrabboxArtifactEvidence, durable = true) {
  const bytes = JSON.stringify(artifacts) + "\n";
  if (Buffer.byteLength(bytes) > manifestLimit) {
    throw new Error("staging artifact evidence exceeds the recovery metadata limit");
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  return { digest, durable: writeAtomic(root, "artifacts-" + digest + ".json", bytes, durable) };
}

function readArtifactRecord(root: string, digest: string) {
  const bytes = readBounded(join(root, "artifacts-" + digest + ".json"), manifestLimit);
  if (createHash("sha256").update(bytes).digest("hex") !== digest) {
    throw new Error("staging artifact evidence does not match its recorded identity");
  }
  try {
    return crabboxArtifactEvidenceSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw new Error("staging artifact evidence has unknown or invalid metadata");
  }
}

function writerClosureRecorded(root: string, generation: string) {
  try {
    return readBounded(join(root, writerClosureName(generation)), 0).length === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function recoveryMetadata(root: string, source: string, recorded?: CrabboxArtifactEvidence) {
  const names = readdirSync(root).toSorted();
  if (names.length > 68) {
    throw new Error("staging has too many metadata generations; inspect it before recovery");
  }
  const known = new Set([receiptName, manifestName, "payload", "recovery.lock"]);
  const sourceIdentity = lstatSync(source, { throwIfNoEntry: false })
    ? identity(source)
    : recorded?.sourceIdentity;
  let artifacts = recorded;
  const generations: string[] = [];
  const receipt = readReceipt(root);
  const mirror = receipt.mirror;
  const writerClosure = receipt.writerGeneration && writerClosureName(receipt.writerGeneration);
  for (const name of names) {
    if (known.has(name)) {
      continue;
    }
    if (name === writerClosure && writerClosureRecorded(root, receipt.writerGeneration!)) {
      generations.push(name);
      continue;
    }
    if (
      mirror &&
      [
        mirrorDatabase,
        `${mirrorDatabase}-journal`,
        `${mirrorDatabase}-wal`,
        `${mirrorDatabase}-shm`,
      ].includes(name)
    ) {
      const stat = lstatSync(join(root, name));
      if (!stat.isFile() && !stat.isSymbolicLink()) {
        throw new Error("source mirror database metadata has an unsupported kind");
      }
      continue;
    }
    const digest = /^artifacts-([a-f0-9]{64})\.json$/u.exec(name)?.[1];
    const record = digest && readArtifactRecord(root, digest);
    if (
      !record ||
      !sourceIdentity ||
      !sameIdentity(sourceIdentity, record.sourceIdentity, receiptDeadline(receipt))
    ) {
      throw new Error(
        "staging has an unknown or replaced metadata sibling; preserve it before recovery",
      );
    }
    if (artifacts && digest !== receipt.artifactManifest) {
      sameInventory(record.entries, artifacts.entries);
    }
    artifacts ??= record;
    generations.push(name);
  }
  return { generations, artifacts };
}

type StagingStatus = {
  id: string;
  directory: string;
  status: "active" | "protected" | "candidate";
  reason: string;
  ownerPid?: number;
  state?: Receipt["state"];
  users?: Receipt["users"];
  kind?: Receipt["kind"];
  hold?: Receipt["hold"];
  leases?: string[];
};

function writerSettlement(root: string, receipt: Receipt): Receipt | undefined {
  if (receipt.users !== "admitted" || receipt.state !== "admitted") {
    return undefined;
  }
  let hold = receipt.hold;
  if (receipt.writerGeneration) {
    if (!writerClosureRecorded(root, receipt.writerGeneration)) {
      return undefined;
    }
  } else {
    const recorded = receipt.ownerProvenance;
    const current = currentProcessProvenance();
    if (
      recorded?.platform !== "darwin" ||
      !current ||
      !sameHost(recorded, current) ||
      recorded.bootId === current.bootId
    ) {
      return undefined;
    }
    if (hold === "writers") {
      hold = undefined;
    }
  }
  return { ...receipt, users: "settled", state: "settled", hold };
}

function metadataStatus(
  root: string,
  receipt: Receipt,
  explicit = false,
  confirmation?: OperatorConfirmation,
): StagingStatus {
  const base = {
    id: receipt.id,
    directory: root,
    ownerPid: receipt.ownerPid,
    state: receipt.state,
    users: receipt.users,
    kind: receipt.kind,
    hold: receipt.hold,
    leases: receipt.leases,
  };
  if (lstatSync(join(root, "recovery.lock"), { throwIfNoEntry: false })) {
    return {
      ...base,
      status: "protected",
      reason:
        "Another or interrupted recovery owns this copy; inspect that operation before manual disposition.",
    };
  }
  const owner = ownerState(receipt, confirmation);
  if (idleMirror(receipt) && (!receipt.ownerProvenance || owner !== "unknown")) {
    return {
      ...base,
      status: receipt.mirror?.disposing ? "candidate" : "protected",
      reason: receipt.mirror?.disposing
        ? "Interrupted idle source mirror disposal; its exclusive slot lock must be acquired before resuming."
        : "Idle source mirror retained for reuse; foreground cleanup or explicit staging recover uses its exclusive mirror lock.",
    };
  }
  if (owner === "unknown") {
    return {
      ...base,
      status: "protected",
      reason:
        "The producer belongs to an unknown host, boot, or PID namespace; inspect this ID for explicit legacy confirmation.",
    };
  }
  if (owner === "active") {
    return {
      ...base,
      status: "active",
      reason: "The producer PID is live or cannot be checked; wait for its cleanup.",
    };
  }
  if (receipt.kind === "worktree") {
    return {
      ...base,
      status: "protected",
      reason:
        "Full-worktree preparation can run hooks or filters. Preserve its raw source and outputs, then verify this exact Git registration before manual disposition; recovery does not adopt it.",
    };
  }
  if (!receipt.durable || !receipt.manifest) {
    return {
      ...base,
      status: "protected",
      reason:
        "Preparation or durable recovery metadata is incomplete; preserve this copy for inspection.",
    };
  }
  const { users, state, hold } = writerSettlement(root, receipt) ?? receipt;
  if (users === "admitted" || state === "preparing") {
    return {
      ...base,
      status: "protected",
      reason: "Writer settlement was not recorded; PID absence does not authorize removal.",
    };
  }
  if (hold === "writers" || hold === "registration") {
    return {
      ...base,
      status: "protected",
      reason:
        "Writer or registration settlement is unverified; inspect and preserve this copy before manual disposition.",
    };
  }
  if (!explicit && (hold || (users === "settled" && state === "settled"))) {
    return {
      ...base,
      status: "protected",
      reason:
        "Claim or diagnostic preservation is incomplete; repair the named destination or lease, then run staging recover with this ID to retry.",
    };
  }
  if (!["prepared", "settled", "preserved", "removing"].includes(state)) {
    return {
      ...base,
      status: "protected",
      reason: "Staging state is inconsistent with recorded ownership; preserve it for inspection.",
    };
  }
  if (!receipt.claims) {
    return {
      ...base,
      status: "protected",
      reason:
        "The original native claims namespace was not recorded; absence in another namespace cannot authorize removal.",
    };
  }
  if (!receipt.witness) {
    return {
      ...base,
      status: "protected",
      reason:
        "No independent retained Git ref is recorded; preserve the snapshot in a retained repository first.",
    };
  }
  return {
    ...base,
    status: "candidate",
    reason: "Source preservation and unchanged contents must still be verified before removal.",
  };
}

function inspectStaging(
  syncRoot: string,
  options: { limit?: number; budgetMs?: number; startAfter?: string } = {},
) {
  const started = performance.now();
  const entries: StagingStatus[] = [];
  let incomplete = false;
  let nextCursor = options.startAfter;
  let skipping = Boolean(options.startAfter);
  let directory;
  try {
    identity(realpathSync(syncRoot));
    currentProcessProvenance();
    directory = opendirSync(syncRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { entries, incomplete, nextCursor: undefined, elapsedMs: performance.now() - started };
    }
    throw error;
  }
  const deadline = performance.now() + (options.budgetMs ?? 250);
  try {
    for (;;) {
      if (
        entries.length >= (options.limit ?? 64) ||
        (entries.length > 0 && performance.now() >= deadline)
      ) {
        incomplete = true;
        break;
      }
      const entry = directory.readSync();
      if (!entry) {
        nextCursor = undefined;
        incomplete = skipping;
        break;
      }
      if (skipping) {
        skipping = entry.name !== options.startAfter;
        continue;
      }
      if (!entry.name.startsWith(prefix)) {
        continue;
      }
      nextCursor = entry.name;
      const root = join(syncRoot, entry.name);
      try {
        const disposalId = entry.name.startsWith(prefix + "disposal-")
          ? entry.name.slice((prefix + "disposal-").length)
          : undefined;
        const disposal = disposalId ? readDisposal(syncRoot, disposalId) : undefined;
        const receipt = disposal
          ? disposal.receipt
          : readMirrorState(syncRoot, entry.name.slice(prefix.length)).receipt;
        if (!receipt && !disposal) {
          throw new Error("staging has no recorded owner");
        }
        const id = disposal?.id ?? receipt!.id;
        if (!entries.some((value) => value.id === id)) {
          entries.push(
            receipt
              ? { ...metadataStatus(join(syncRoot, prefix + id), receipt), directory: root }
              : {
                  id,
                  directory: root,
                  status: "candidate",
                  reason:
                    "Recorded empty source mirror slot disposal; its allocation and slot locks must be acquired before resuming.",
                },
          );
        }
      } catch {
        entries.push({
          id: entry.name,
          directory: root,
          status: "protected",
          reason: "Unmarked, unknown, replaced or unreadable staging; no automatic adoption.",
        });
      }
    }
  } finally {
    directory.closeSync();
  }
  return { entries, incomplete, nextCursor, elapsedMs: performance.now() - started };
}

function capsuleTransport(manifest: Manifest) {
  const bundlePath = ".openclaw-crabbox-changed-gate.bundle";
  const bundle = manifest.entries.find((entry) => entry.path === "source/" + bundlePath);
  if (bundle?.kind !== "file" || bundle.mode !== "100644" || !bundle.blob) {
    return undefined;
  }
  const files: FrozenSource["files"] = [
    ...manifest.source.files,
    { path: bundlePath, mode: bundle.mode, blob: bundle.blob },
  ];
  const directories = new Map<string, { name: string; mode: string; blob: string }[]>([["", []]]);
  for (const file of files) {
    const parts = file.path.split("/");
    const name = parts.pop()!;
    for (let count = 1; count <= parts.length; count++) {
      const directory = parts.slice(0, count).join("/");
      if (!directories.has(directory)) {
        directories.set(directory, []);
      }
    }
    directories.get(parts.join("/"))!.push({ name, mode: file.mode, blob: file.blob });
  }
  for (const directory of [...directories.keys()].toSorted((a, b) => b.length - a.length)) {
    const entries = directories.get(directory)!;
    entries.sort((a, b) =>
      Buffer.compare(
        Buffer.from(a.name + (a.mode === "40000" ? "/" : "")),
        Buffer.from(b.name + (b.mode === "40000" ? "/" : "")),
      ),
    );
    const content = Buffer.concat(
      entries.flatMap(({ name, mode, blob: oid }) => [
        Buffer.from(`${mode} ${name}\0`),
        Buffer.from(oid, "hex"),
      ]),
    );
    const bytes = Buffer.concat([Buffer.from(`tree ${content.length}\0`), content]);
    const hash = createHash("sha1").update(bytes).digest("hex");
    if (!directory) {
      const objectDirectory = "source/.git/objects/" + hash.slice(0, 2);
      return { files, bytes, objectDirectory, objectPath: objectDirectory + "/" + hash.slice(2) };
    }
    const parent = dirname(directory);
    directories.get(parent === "." ? "" : parent)!.push({
      name: basename(directory),
      mode: "40000",
      blob: hash,
    });
  }
  return undefined;
}

function validatePayload(
  root: string,
  receipt: Receipt,
  manifest: Manifest,
  witness: SourceWitness,
  retainedOutputs: Entry[],
) {
  const payload = join(root, "payload");
  const present = lstatSync(payload, { throwIfNoEntry: false });
  if (!present && receipt.state === "removing") {
    return "[]";
  }
  assertIdentity(payload, receipt.payloadIdentity);
  const entries = manifest.artifacts
    ? manifest.entries.filter((entry) => !artifactPath(entry.path))
    : manifest.entries;
  const expected = new Map([...entries, ...retainedOutputs].map((entry) => [entry.path, entry]));
  if (
    expected.size !== entries.length + retainedOutputs.length ||
    [...expected.keys()].some((path) => !safeRelative(path))
  ) {
    throw new Error("staging manifest contains duplicate or unsafe paths");
  }
  const actual = inventory(payload, new Map(), Boolean(manifest.artifacts));
  const transport = receipt.kind === "capsule" ? capsuleTransport(manifest) : undefined;
  const addedTree = transport && actual.some((entry) => entry.path === transport.objectPath);
  let changedIndex = false;
  for (const entry of actual) {
    const frozen = expected.get(entry.path);
    if (!frozen && transport && addedTree) {
      if (entry.path === transport.objectDirectory && entry.kind === "directory") {
        continue;
      }
      if (entry.path === transport.objectPath && entry.kind === "file" && entry.mode === "100644") {
        const bytes = inflateSync(readBounded(join(payload, entry.path), manifestLimit), {
          maxOutputLength: transport.bytes.length,
        });
        if (!bytes.equals(transport.bytes)) {
          throw new Error("staging transport tree no longer matches the sealed source and bundle");
        }
        continue;
      }
    }
    if (!frozen || frozen.kind !== entry.kind || frozen.mode !== entry.mode) {
      throw new Error("staging contents changed or gained an entry: " + entry.path);
    }
    if (frozen.blob !== entry.blob) {
      if (transport && entry.path === "source/.git/index" && entry.kind === "file") {
        changedIndex = true;
      } else {
        throw new Error("staging contents changed or gained an entry: " + entry.path);
      }
    }
    expected.delete(entry.path);
  }
  if (expected.size && receipt.state !== "removing") {
    throw new Error("staging contents are missing before disposal");
  }
  if (changedIndex && transport) {
    verifyCapsuleIndex(witness.gitDir, join(payload, "source/.git/index"), transport.files);
  }
  return JSON.stringify(actual);
}

type RecoveryOptions = {
  binary: string;
  cwd: string;
  witness?: SourceWitness;
  signal?: AbortSignal;
  dryRun?: boolean;
  confirmSameHostPriorBoot?: boolean;
  receiptSha256?: string;
  foreground?: { key: string; digest?: string; missing: boolean };
};

async function recoverStaging(syncRoot: string, id: string, options: RecoveryOptions) {
  if (!z.uuid().safeParse(id).success) {
    return { id, recovered: false, reason: "Choose a recorded staging ID from staging inspect." };
  }
  const root = join(syncRoot, prefix + id);
  const source = join(root, "payload", "source");
  let locked = false;
  let unsettled = false;
  let releaseMirror: (() => void) | undefined;
  let lockedRoot: Identity | undefined;
  let lockedDirectory: Identity | undefined;
  const lockOwner = JSON.stringify({ pid: process.pid, generation: randomUUID() }) + "\n";
  const lock = join(root, "recovery.lock");
  let confirmation: OperatorConfirmation | undefined;
  let originalDigest: string | undefined;
  const acquireRecoveryLock = () => {
    mkdirSync(lock, { mode: 0o700 });
    locked = true;
    lockedRoot = identity(root);
    lockedDirectory = identity(lock);
    writeFileSync(join(lock, "owner.json"), lockOwner, { mode: 0o600, flag: "wx" });
  };
  const releaseRecoveryLock = () => {
    if (!locked || unsettled || !lockedRoot || !lockedDirectory) {
      return;
    }
    assertIdentity(root, lockedRoot);
    assertIdentity(lock, lockedDirectory);
    if (readBounded(join(lock, "owner.json"), headerLimit).toString("utf8") !== lockOwner) {
      throw new Error("staging recovery lock ownership changed");
    }
    rmSync(join(lock, "owner.json"));
    rmdirSync(lock);
    locked = false;
  };
  const checkUsers = async (
    receipt: Receipt | undefined,
    heldMirror = false,
    key = receipt?.mirror && !holdsMirrorSlot(syncRoot, receipt)
      ? undefined
      : (receipt?.mirror?.key ?? options.foreground?.key),
  ) => {
    const slot = key ? join(syncRoot, "mirrors", key) : undefined;
    const result = await verifyNoStagingUsers({
      roots: [root, ...(slot ? [slot] : [])].filter((path) =>
        lstatSync(path, { throwIfNoEntry: false }),
      ),
      ignoredFiles: heldMirror && slot ? [join(slot, "lock")] : [],
      signal: options.signal,
    });
    if (!result.ok) {
      unsettled ||= result.unjoined === true;
      throw new Error(result.reason);
    }
  };
  const assertProducerAbsent = (receipt: Receipt) => {
    if (ownerState(receipt, confirmation) !== "absent") {
      throw new Error("The producer's absence can no longer be established.");
    }
    if (confirmation) {
      assertIdentity(dirname(root), confirmation.syncRootIdentity);
      assertIdentity(root, confirmation.rootIdentity);
    }
  };
  try {
    options.signal?.throwIfAborted();
    const { receipt: before, disposal: recordedDisposal } = readMirrorState(syncRoot, id);
    originalDigest = before ? receiptDigest(before) : undefined;
    const originalSignature = before ? receiptSignature(before) : undefined;
    const assertForeground = () => {
      if (!options.foreground) {
        return;
      }
      const current = mirrorSlot(syncRoot, options.foreground.key, id);
      if (
        current.id !== id ||
        current.disposal ||
        (current.receipt ? receiptDigest(current.receipt) : undefined) !==
          options.foreground.digest ||
        (current.receipt && (!idleMirror(current.receipt) || current.receipt.mirror?.disposing)) ||
        (options.foreground.missing &&
          (!current.receipt || !missingMirrorRepository(current.receipt.repository)))
      ) {
        throw new Error("Source mirror changed after cleanup selection; retained.");
      }
    };
    assertForeground();
    if (options.confirmSameHostPriorBoot && (!before || recordedDisposal || idleMirror(before))) {
      throw new Error("Prior-boot confirmation is per-ID and only for non-idle legacy capsules.");
    }
    if (before && options.confirmSameHostPriorBoot) {
      confirmation = confirmPriorBoot(root, before, options.receiptSha256, Boolean(options.dryRun));
    }
    if (before?.ownerProvenance && ownerState(before) === "unknown") {
      throw new Error("The recorded producer host or PID namespace does not match this process.");
    }
    if (recordedDisposal || (before && idleMirror(before)) || options.foreground) {
      if (options.dryRun) {
        throw new Error(
          "This inspection evaluates non-idle capsule recovery; idle/disposal records use their separate slot-locked workflow.",
        );
      }
      const key = recordedDisposal?.key ?? before?.mirror?.key ?? options.foreground!.key;
      const slotIdentity = recordedDisposal?.slotIdentity ?? before?.mirror?.slotIdentity;
      let allocation = mirrorLock(
        join(syncRoot, "mirrors", ".allocation.lock"),
        !options.foreground,
      );
      if (!allocation) {
        return {
          id,
          recovered: false,
          reason: "Source mirror allocation is busy; retry after the active command finishes.",
        };
      }
      let victim: ReturnType<typeof claimIdleMirror>;
      try {
        const slot = join(syncRoot, "mirrors", key);
        if (recordedDisposal && !lstatSync(root, { throwIfNoEntry: false })) {
          const present = lstatSync(slot, { throwIfNoEntry: false });
          const current = present ? mirrorSlot(syncRoot, key, id) : undefined;
          if (!current || (current.receipt && current.id !== id)) {
            removeDisposal(syncRoot, recordedDisposal);
            return {
              id,
              recovered: true,
              reason: "Completed source mirror disposal record removed.",
            };
          }
          if (!slotIdentity || !sameIdentity(current.slotIdentity, slotIdentity)) {
            throw new Error("Source mirror disposal slot identity changed.");
          }
        }
        victim = claimIdleMirror(syncRoot, key, id);
        allocation();
        allocation = undefined;
        if (victim) {
          assertForeground();
          if (before && lstatSync(root, { throwIfNoEntry: false })) {
            acquireRecoveryLock();
          }
          await checkUsers(before, true, key);
          assertForeground();
          releaseRecoveryLock();
          options.signal?.throwIfAborted();
          victim.removePayload();
          allocation = mirrorLock(
            join(syncRoot, "mirrors", ".allocation.lock"),
            !options.foreground,
          );
          if (!allocation) {
            throw new Error(
              "Source mirror allocation is busy; recorded disposal retained for recovery.",
            );
          }
          victim.removeSlot();
        }
        const recovered = Boolean(victim);
        return {
          id,
          recovered,
          reason: recovered
            ? "Explicitly disposable idle source mirror removed."
            : "Source mirror is in use or its ownership changed; retained.",
        };
      } finally {
        if (!unsettled) {
          victim?.release();
        }
        allocation?.();
      }
    }
    if (!before) {
      throw new Error("Staging has no recorded owner.");
    }
    const selectedWitness = options.witness ?? before.witness;
    const status = metadataStatus(
      root,
      { ...before, witness: selectedWitness },
      true,
      confirmation,
    );
    if (status.status !== "candidate") {
      return {
        id,
        recovered: false,
        eligible: false,
        receiptSha256: originalDigest,
        reason: status.reason,
      };
    }
    const initialManifest = readManifest(root, before);
    const initialArtifacts = before.artifactManifest
      ? readArtifactRecord(root, before.artifactManifest)
      : initialManifest.artifacts;
    recoveryMetadata(root, source, initialArtifacts);
    if (
      before.mirror &&
      holdsMirrorSlot(syncRoot, before) &&
      mirrorSlot(syncRoot, before.mirror.key).root !== root
    ) {
      throw new Error("Source mirror staging ownership changed before recovery.");
    }
    if (!options.dryRun) {
      acquireRecoveryLock();
    }
    await checkUsers(before);
    if (receiptSignature(readReceipt(root)) !== originalSignature) {
      throw new Error("staging receipt changed during live-user inspection");
    }
    assertProducerAbsent(before);
    if (before.mirror && holdsMirrorSlot(syncRoot, before) && !options.dryRun) {
      const allocation = mirrorLock(join(syncRoot, "mirrors", ".allocation.lock"), true);
      if (!allocation) {
        return {
          id,
          recovered: false,
          reason: "Source mirror allocation is busy; retry after the active command finishes.",
        };
      }
      try {
        const slot = mirrorSlot(syncRoot, before.mirror.key);
        if (slot.root !== root) {
          throw new Error("Source mirror staging ownership changed before recovery.");
        }
        releaseMirror = mirrorLock(join(slot.slot, "lock"));
        if (!releaseMirror) {
          return {
            id,
            recovered: false,
            reason: "Source mirror has an active lock owner; retained.",
          };
        }
      } finally {
        allocation();
      }
    }
    let receipt = readReceipt(root);
    if (receiptSignature(receipt) !== originalSignature) {
      throw new Error("staging ownership changed while acquiring recovery");
    }
    assertProducerAbsent(receipt);
    let currentSignature = originalSignature;
    const assertCurrentReceipt = () => {
      if (receiptSignature(readReceipt(root)) !== currentSignature) {
        throw new Error("staging ownership changed during preservation verification");
      }
      assertProducerAbsent(receipt);
      if (options.dryRun) {
        if (lstatSync(lock, { throwIfNoEntry: false })) {
          throw new Error("Another recovery acquired this copy during inspection.");
        }
      } else {
        assertIdentity(lock, lockedDirectory!);
        if (readBounded(join(lock, "owner.json"), headerLimit).toString("utf8") !== lockOwner) {
          throw new Error("staging recovery lock ownership changed");
        }
      }
    };
    const saveReceipt = (next: Receipt) => {
      if (options.dryRun) {
        throw new Error("Inspection cannot write recovery metadata.");
      }
      assertCurrentReceipt();
      upgradeReceiptIdentities(root, next);
      receipt = receiptSchema.parse(next);
      const bytes = JSON.stringify(receipt) + "\n";
      if (!writeAtomic(root, receiptName, bytes)) {
        receipt.durable = false;
        writeAtomic(root, receiptName, JSON.stringify(receipt) + "\n", false);
        throw new Error("Durable recovery updates are unavailable; staging remains protected.");
      }
      receipt = readReceipt(root);
      currentSignature = receiptSignature(receipt);
    };
    if (receipt.users === "admitted") {
      const settled = writerSettlement(root, receipt);
      if (!settled) {
        throw new Error("Staging writer settlement changed while acquiring recovery.");
      }
      if (options.dryRun) {
        receipt = settled;
      } else {
        saveReceipt(settled);
      }
    }
    if (confirmation && !options.dryRun) {
      saveReceipt({
        ...receipt,
        operatorConfirmation: confirmation,
        syncRootIdentity: confirmation.syncRootIdentity,
      });
    }
    const checkClaims = async () => {
      const claims = await verifyNoStagingClaims({
        binary: options.binary,
        cwd: options.cwd,
        namespace: receipt.claims!,
        legacyBeforeNs: receiptDeadline(receipt),
        sourceRoot: root,
        signal: options.signal,
      });
      if (!claims.ok) {
        unsettled ||= claims.unjoined === true;
        if (!unsettled && !options.dryRun) {
          saveReceipt({
            ...receipt,
            hold: "claims",
            leases: claims.matchingLeaseIds ?? receipt.leases,
          });
        }
        throw new Error(
          claims.reason +
            (claims.matchingLeaseIds?.length
              ? " Matching leases: " + JSON.stringify(claims.matchingLeaseIds)
              : ""),
          { cause: claims.error },
        );
      }
    };
    await checkClaims();
    let manifest = readManifest(root, receipt);
    if (receipt.artifactManifest) {
      manifest = { ...manifest, artifacts: readArtifactRecord(root, receipt.artifactManifest) };
    }
    const { artifacts: previous } = recoveryMetadata(root, source, manifest.artifacts);
    const retainedOutputs: Entry[] = [];
    const outputFiles: FrozenSource["files"] = [];
    const outputDirectories: string[] = [];
    if (
      receipt.users === "settled" &&
      lstatSync(join(root, "payload"), { throwIfNoEntry: false })
    ) {
      const sealed = new Set(manifest.entries.map((entry) => entry.path));
      const actual = inventory(join(root, "payload"), new Map(), true);
      for (const entry of actual) {
        if (
          sealed.has(entry.path) ||
          !entry.path.startsWith("source/") ||
          entry.path.split("/").some((part) => part.toLowerCase() === ".git")
        ) {
          continue;
        }
        if (entry.kind === "directory") {
          outputDirectories.push(entry.path.slice(7));
        } else if (
          entry.kind === "file" &&
          (entry.mode === "100644" || entry.mode === "100755") &&
          entry.blob
        ) {
          outputFiles.push({ path: entry.path.slice(7), mode: entry.mode, blob: entry.blob });
        } else {
          continue;
        }
        retainedOutputs.push(entry);
      }
    }
    const witness = await verifySourceWitness({
      source: { ...manifest.source, files: [...manifest.source.files, ...outputFiles] },
      directories: outputDirectories,
      witness: selectedWitness!,
      payloadRoot: root,
      signal: options.signal,
    });
    if (!witness.ok) {
      unsettled ||= witness.unjoined === true;
      return {
        id,
        recovered: false,
        eligible: false,
        receiptSha256: originalDigest,
        operatorConfirmation: options.dryRun ? undefined : confirmation,
        reason: witness.reason,
      };
    }
    if (receipt.users === "settled") {
      try {
        if (!manifest.artifacts) {
          throw new Error("Diagnostic preservation was not recorded.");
        }
        verifyPreservedCrabboxArtifacts(
          source,
          manifest.artifacts,
          receipt.state === "removing",
          receiptDeadline(receipt),
        );
      } catch (error) {
        if (options.dryRun || receipt.state === "removing") {
          throw error;
        }
        if (!receipt.repositoryIdentity) {
          throw new Error(
            "Original repository identity is unavailable; preserve diagnostics manually.",
            { cause: error },
          );
        }
        assertCurrentReceipt();
        const original = lstatSync(receipt.repository, { bigint: true, throwIfNoEntry: false });
        const deadline = receiptDeadline(receipt);
        const originalPresent =
          original?.isDirectory() &&
          sameIdentity(
            identity(receipt.repository, original),
            receipt.repositoryIdentity,
            deadline,
          );
        const artifacts = preserveCrabboxArtifacts(
          source,
          originalPresent ? receipt.repository : witness.witness.gitDir,
          originalPresent ? receipt.repositoryIdentity : undefined,
          deadline,
          previous,
        );
        if (!artifacts?.durable) {
          throw new Error("Durable diagnostic preservation could not be established.", {
            cause: error,
          });
        }
        manifest = { ...manifest, artifacts };
        const saved = writeArtifactRecord(root, artifacts);
        if (!saved.durable) {
          throw new Error("Durable artifact evidence could not be recorded.", { cause: error });
        }
        saveReceipt({
          ...receipt,
          artifactManifest: saved.digest,
          state: "preserved",
          hold: undefined,
        });
      }
    }
    await checkClaims();
    await checkUsers(receipt, Boolean(releaseMirror));
    options.signal?.throwIfAborted();
    validatePayload(root, receipt, manifest, witness.witness, retainedOutputs);
    if (manifest.artifacts) {
      verifyPreservedCrabboxArtifacts(
        source,
        manifest.artifacts,
        receipt.state === "removing",
        receiptDeadline(receipt),
      );
    }
    const { generations } = recoveryMetadata(root, source, manifest.artifacts);
    await witness.revalidate();
    if (options.dryRun) {
      witness.assertCurrent();
      assertCurrentReceipt();
      return {
        id,
        recovered: false,
        eligible: true,
        receiptSha256: originalDigest,
        confirmationRequired: Boolean(confirmation),
        requiresExclusiveLocks: true,
        reason:
          "Read-only recovery checks passed; actual recovery must reacquire locks and revalidate this receipt.",
      };
    }
    saveReceipt({ ...receipt, state: "removing", hold: undefined, witness: selectedWitness });
    witness.assertCurrent();
    assertCurrentReceipt();
    rmSync(join(root, "payload"), { recursive: true, force: true });
    rmSync(join(root, manifestName));
    for (const name of generations) {
      rmSync(join(root, name));
    }
    if (receipt.mirror) {
      for (const name of [
        mirrorDatabase,
        `${mirrorDatabase}-journal`,
        `${mirrorDatabase}-wal`,
        `${mirrorDatabase}-shm`,
      ]) {
        rmSync(join(root, name), { force: true });
      }
    }
    rmSync(join(root, receiptName));
    rmSync(join(lock, "owner.json"));
    rmdirSync(lock);
    locked = false;
    rmdirSync(root);
    return {
      id,
      recovered: true,
      operatorConfirmation: confirmation,
      reason:
        "Independent retained source, diagnostics, and native claims verified; abandoned staging removed.",
    };
  } catch (error) {
    unsettled ||= hasUnjoinedWork(error);
    const reason =
      (error as NodeJS.ErrnoException).code === "EEXIST"
        ? "Another or interrupted recovery owns this copy; its recovery lock must remain protected."
        : error instanceof Error
          ? error.message
          : "Staging recovery could not be verified.";
    return {
      id,
      recovered: false,
      eligible: false,
      receiptSha256: originalDigest,
      operatorConfirmation: options.dryRun ? undefined : confirmation,
      reason,
      unjoined: unsettled,
    };
  } finally {
    try {
      releaseRecoveryLock();
    } catch {}
    if (!unsettled) {
      releaseMirror?.();
    }
  }
}

export async function runStagingCommand(
  args: string[],
  syncRoot: string,
  options: RecoveryOptions,
) {
  if (
    args[0] === "inspect" &&
    (args.length === 1 ||
      (args.length === 3 &&
        args[1] === "--after" &&
        args[2]!.startsWith(prefix) &&
        basename(args[2]!) === args[2]))
  ) {
    console.log(JSON.stringify(inspectStaging(syncRoot, { startAfter: args[2] }), null, 2));
    return 0;
  }
  if (args[0] === "recover" || (args[0] === "inspect" && args[1] && !args[1].startsWith("--"))) {
    try {
      const parsed = parseArgs({
        args: args.slice(1),
        allowPositionals: true,
        strict: true,
        tokens: true,
        options: {
          "same-host-prior-boot": { type: "boolean" },
          "confirm-same-host-prior-boot": { type: "boolean" },
          "receipt-sha256": { type: "string" },
          "witness-repo": { type: "string" },
          "witness-ref": { type: "string" },
        },
      });
      const flags = parsed.tokens
        .filter((token) => token.kind === "option")
        .map((token) => token.name);
      const dryRun = args[0] === "inspect";
      const values = parsed.values;
      if (
        parsed.positionals.length !== 1 ||
        new Set(flags).size !== flags.length ||
        (dryRun && (values["confirm-same-host-prior-boot"] || values["receipt-sha256"])) ||
        (!dryRun && values["same-host-prior-boot"])
      ) {
        throw new Error(
          "Choose exactly one staging ID and use inspection or confirmation flags only with their matching command.",
        );
      }
      const confirm = dryRun
        ? values["same-host-prior-boot"]
        : values["confirm-same-host-prior-boot"];
      const digest = values["receipt-sha256"];
      if (
        (!dryRun && Boolean(confirm) !== Boolean(digest)) ||
        (digest && !/^[a-f0-9]{64}$/u.test(digest))
      ) {
        throw new Error(
          "Legacy recovery requires --confirm-same-host-prior-boot and the exact --receipt-sha256 from inspection.",
        );
      }
      let witness: SourceWitness | undefined;
      if (values["witness-repo"] || values["witness-ref"]) {
        if (!values["witness-repo"] || !values["witness-ref"]) {
          throw new Error("Supply both --witness-repo and --witness-ref, with one value each.");
        }
        witness = selectSourceWitness(values["witness-repo"], values["witness-ref"]);
      }
      const result = await recoverStaging(realpathSync(syncRoot), parsed.positionals[0]!, {
        ...options,
        witness,
        dryRun,
        confirmSameHostPriorBoot: confirm,
        receiptSha256: digest,
      });
      console.log(
        JSON.stringify({ ...result, ...(dryRun ? { inspectionOnly: true } : {}) }, null, 2),
      );
      return dryRun ? 0 : result.recovered ? 0 : 1;
    } catch (error) {
      console.log(
        JSON.stringify(
          {
            id: args[1],
            recovered: false,
            eligible: false,
            reason:
              error instanceof Error ? error.message : "Recovery options could not be verified.",
          },
          null,
          2,
        ),
      );
      return 1;
    }
  }
  console.log(
    "Usage: node scripts/crabbox-wrapper.mjs staging inspect [--after <nextCursor>]\n       node scripts/crabbox-wrapper.mjs staging inspect <id> [--same-host-prior-boot]\n       node scripts/crabbox-wrapper.mjs staging recover <id> [--confirm-same-host-prior-boot --receipt-sha256 <digest>] [--witness-repo <path> --witness-ref <full-ref>]\n\nOnly positively settled, unchanged staging with independently retained source and preserved diagnostics can be removed. Existing native claims are inspected without provider calls or claim mutation.",
  );
  return args.length === 0 || args[0] === "--help" ? 0 : 2;
}
