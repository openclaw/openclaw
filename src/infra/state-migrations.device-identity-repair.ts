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
import { storedDeviceIdentityToRow } from "./device-identity-material.js";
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

/** `invalid` is the Doctor-repairable storage error; any other failure is `unreadable`. */
function readCanonicalIdentity(
  env: NodeJS.ProcessEnv,
  identityKey: LegacyDeviceIdentitySource["identityKey"],
): "readable" | "invalid" | "unreadable" {
  try {
    // Planning must preserve WAL/SHM files as well as SQLite rows.
    withArtifactPreservingStateReads(() => readStoredDeviceIdentityReadOnly({ env, identityKey }));
    return "readable";
  } catch (error) {
    return error instanceof DeviceIdentityStorageError ? "invalid" : "unreadable";
  }
}

/** A retained file used to send boot through the pass that repairs an invalid identity row. */
export function canonicalDeviceIdentitiesReadable(env: NodeJS.ProcessEnv): boolean {
  return IDENTITY_SOURCES.every(([key]) => readCanonicalIdentity(env, key) === "readable");
}

/**
 * The importers' receipt reader, under inspection custody whose admission runs their readiness
 * policy read-only. A rollback journal (custody would recover it through a writer) or any
 * failure returns no claims, so the import is planned as from file presence. Bounded: one open
 * of the small local credential store; no agent database.
 */
export function readRecordedLegacyImports(
  env: NodeJS.ProcessEnv,
): ClientCredentialReceipt["legacyImports"] {
  try {
    if (fs.existsSync(`${resolveClientCredentialStorePath(env)}-journal`)) {
      return {};
    }
    return withArtifactPreservingStateReads(() => {
      using owner = openClientCredentialCustody(env, { inspect: true });
      if (!owner) {
        return {};
      }
      return (
        owner.transaction(() => readClientCredentialReceipt(owner.database))?.receipt
          .legacyImports ?? {}
      );
    });
  } catch {
    return {};
  }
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
  const recorded = retained.some(Boolean) ? readRecordedLegacyImports(env) : {};
  const claimed = located.map(
    (source, index) => retained[index] && Boolean(recorded[`identity:${source.identityKey}`]),
  );
  const canonical =
    doctorAuthorized || claimed.some(Boolean)
      ? located.map((source) => readCanonicalIdentity(env, source.identityKey))
      : [];
  const settled = canonical.every((state) => state === "readable");
  const sources = located.map((entry, index) => {
    const source: LegacyDeviceIdentitySource = Object.assign(entry, {
      consumed: claimed[index] && settled,
      hasLegacy: false,
      hasInvalidCanonical: doctorAuthorized && canonical[index] === "invalid",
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
