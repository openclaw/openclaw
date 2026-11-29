// Owner-authorized detection and Doctor-only replacement for invalid device identity rows.
import fs from "node:fs";
import path from "node:path";
import { withArtifactPreservingStateReads } from "../state/openclaw-state-db-readonly.js";
import { resolveClientCredentialStorePath } from "./client-credential-paths.js";
import { readClientCredentialReceipt } from "./client-credential-readiness.js";
import type { ClientCredentialReceipt } from "./client-credential-receipt.js";
import {
  openClientCredentialCustody,
  runClientCredentialOperationForDoctor,
} from "./client-credential-store.js";
import {
  identityFromCredentialResult,
  storedDeviceIdentityToRow,
} from "./device-identity-material.js";
import {
  DeviceIdentityStorageError,
  generateStoredDeviceIdentity,
  readStoredDeviceIdentityReadOnly,
} from "./device-identity-store.js";
import { formatErrorMessage } from "./errors.js";
import { pathMayExistSync } from "./path-existence.js";
import type {
  LegacyDeviceIdentityDetection,
  LegacyDeviceIdentitySource,
} from "./state-migrations.device-identity.types.js";
import type { MigrationMessages } from "./state-migrations.types.js";

const DOCTOR_CLAIM_SUFFIX = ".doctor-importing";
const NATIVE_CLAIM_SUFFIX = ".native-importing";

const IDENTITY_SOURCES = [
  ["primary", "device.json"],
  ["node", "node-device.json"],
  ["shareExtension", "share-device.json"],
] as const;

type CanonicalIdentity = "readable" | "invalid" | "unreadable";
type IdentityKey = LegacyDeviceIdentitySource["identityKey"];
/** What detection needs from the local credential store, read in one inspection custody. */
export type ClientCredentialFacts = {
  legacyImports: ClientCredentialReceipt["legacyImports"];
  canonical: Record<IdentityKey, CanonicalIdentity>;
};

/** `invalid` is the Doctor-repairable storage error; any other failure is `unreadable`. */
function classifyCanonicalRead(read: () => unknown): CanonicalIdentity {
  try {
    read();
    return "readable";
  } catch (error) {
    return error instanceof DeviceIdentityStorageError ? "invalid" : "unreadable";
  }
}

/**
 * The importers' receipt reader and the canonical identity rows, under one inspection custody
 * whose admission runs the importers' readiness policy read-only. A rollback journal (custody
 * would recover it through a writer) or any failure yields no claims, so the import is planned
 * as from file presence; with a journal, rows are read as before this change. Bounded: one
 * open of the small local credential store; no agent database.
 */
export function readClientCredentialFacts(env: NodeJS.ProcessEnv): ClientCredentialFacts {
  const facts: ClientCredentialFacts = {
    legacyImports: {},
    canonical: { primary: "unreadable", node: "unreadable", shareExtension: "unreadable" },
  };
  // Planning must preserve WAL/SHM files as well as SQLite rows.
  withArtifactPreservingStateReads(() => {
    if (fs.existsSync(`${resolveClientCredentialStorePath(env)}-journal`)) {
      for (const [identityKey] of IDENTITY_SOURCES) {
        facts.canonical[identityKey] = classifyCanonicalRead(() =>
          readStoredDeviceIdentityReadOnly({ env, identityKey }),
        );
      }
      return;
    }
    try {
      using owner = openClientCredentialCustody(env, { inspect: true });
      if (!owner) {
        return;
      }
      facts.legacyImports =
        owner.transaction(() => readClientCredentialReceipt(owner.database))?.receipt
          .legacyImports ?? {};
      for (const [identityKey] of IDENTITY_SOURCES) {
        facts.canonical[identityKey] = classifyCanonicalRead(() =>
          identityFromCredentialResult(
            owner.run({ kind: "identity.read", identity_key: identityKey }),
          ),
        );
      }
    } catch {
      /* Admission failed: no claims, every row unreadable. */
    }
  });
  return facts;
}

/** A retained file used to send boot through the pass that repairs an invalid identity row. */
export function canonicalDeviceIdentitiesReadable(facts: ClientCredentialFacts): boolean {
  return Object.values(facts.canonical).every((state) => state === "readable");
}

/**
 * Detect retired paths for an authorized importer; only Doctor may rotate invalid SQLite state.
 * Retained JSON is consumed, not pending, when the receipt records its import, no claim file
 * remains and every canonical row reads valid.
 */
export function detectLegacyDeviceIdentity(params: {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  doctorOnlyStateMigrations?: boolean;
}): LegacyDeviceIdentityDetection {
  const env = { ...(params.env ?? process.env), OPENCLAW_STATE_DIR: params.stateDir };
  const doctorAuthorized = params.doctorOnlyStateMigrations === true;
  const located = IDENTITY_SOURCES.map(([identityKey, filename]) => {
    const sourcePath = path.join(params.stateDir, "identity", filename);
    return {
      identityKey,
      sourcePath,
      claimPath: `${sourcePath}${DOCTOR_CLAIM_SUFFIX}`,
      nativeClaimPath: `${sourcePath}${NATIVE_CLAIM_SUFFIX}`,
    };
  });
  const retained = located.map(
    (source) =>
      pathMayExistSync(source.sourcePath) &&
      !pathMayExistSync(source.claimPath) &&
      !pathMayExistSync(source.nativeClaimPath),
  );
  const facts =
    doctorAuthorized || retained.some(Boolean) ? readClientCredentialFacts(env) : undefined;
  const claimed = located.map(
    (source, index) =>
      retained[index] && Boolean(facts?.legacyImports[`identity:${source.identityKey}`]),
  );
  const settled = facts !== undefined && canonicalDeviceIdentitiesReadable(facts);
  const sources = located.map((entry, index) => {
    const source: LegacyDeviceIdentitySource = Object.assign(entry, {
      consumed: claimed[index] && settled,
      hasLegacy: false,
      hasInvalidCanonical: doctorAuthorized && facts?.canonical[entry.identityKey] === "invalid",
    });
    source.hasLegacy = doctorAuthorized && hasLegacyDeviceIdentityPath(source);
    return source;
  });
  return {
    sources,
    hasLegacy: sources.some((source) => source.hasLegacy),
    hasInvalidCanonical: sources.some((source) => source.hasInvalidCanonical),
  };
}

/** Pending import work at this source: a claim file, or retained JSON not yet consumed. */
export function hasLegacyDeviceIdentityPath(detected: LegacyDeviceIdentitySource): boolean {
  return (
    pathMayExistSync(detected.claimPath) ||
    pathMayExistSync(detected.nativeClaimPath) ||
    (!detected.consumed && pathMayExistSync(detected.sourcePath))
  );
}

/** Generate a replacement only after the caller acquires Doctor's exclusive state lock. */
export async function repairInvalidCanonicalIdentity(
  env: NodeJS.ProcessEnv,
  identityKey: LegacyDeviceIdentitySource["identityKey"],
): Promise<MigrationMessages> {
  try {
    const result = await runClientCredentialOperationForDoctor(env, {
      kind: "identity.repair",
      identity: storedDeviceIdentityToRow(identityKey, generateStoredDeviceIdentity()),
    });
    if (result.kind !== "identityRepair") {
      throw new Error("Client credential owner returned an unexpected repair result.");
    }
    if (!result.repaired) {
      return { changes: [], warnings: [] };
    }
    if (!result.rotated) {
      return {
        changes: [`Repaired invalid ${identityKey} device identity metadata in SQLite.`],
        warnings: [],
      };
    }
    return {
      changes: [`Replaced invalid ${identityKey} device identity in SQLite.`],
      warnings: [],
      notices: ["The repaired device has a new identity and must be approved again."],
    };
  } catch (error) {
    return {
      changes: [],
      warnings: [`Failed repairing invalid SQLite device identity: ${formatErrorMessage(error)}`],
    };
  }
}
