// Owner-authorized detection and Doctor-only replacement for invalid device identity rows.
import path from "node:path";
import { withArtifactPreservingStateReads } from "../state/openclaw-state-db-readonly.js";
import { runClientCredentialOperationForDoctor } from "./client-credential-store.js";
import { storedDeviceIdentityToRow } from "./device-identity-material.js";
import {
  DeviceIdentityStorageError,
  generateStoredDeviceIdentity,
  readStoredDeviceIdentityReadOnly,
} from "./device-identity-store.js";
import { formatErrorMessage } from "./errors.js";
import { pathMayExistSync } from "./path-existence.js";
import {
  isLegacyClientCredentialImportRecorded,
  readRecordedLegacyClientCredentialImports,
} from "./state-migrations.device-identity-receipt.js";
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

/** Read one canonical row; `invalid` is the Doctor-repairable storage error, `unreadable` any other failure. */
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

/**
 * Retained JSON settles only while every canonical identity row reads valid: a retained file
 * used to make boot take the pass whose full detection repairs an invalid row.
 */
export function canonicalDeviceIdentitiesReadable(env: NodeJS.ProcessEnv): boolean {
  return IDENTITY_SOURCES.every(
    ([identityKey]) => readCanonicalIdentity(env, identityKey) === "readable",
  );
}

/**
 * Detect retired paths for an authorized importer; only Doctor may rotate invalid SQLite state.
 * Retained JSON whose import the receipt records is consumed, not pending, while every
 * canonical row reads valid and no claim file remains.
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
    const claimPath = `${sourcePath}${DOCTOR_CLAIM_SUFFIX}`;
    const nativeClaimPath = `${sourcePath}${NATIVE_CLAIM_SUFFIX}`;
    const retainedOnly =
      pathMayExistSync(sourcePath) &&
      !pathMayExistSync(claimPath) &&
      !pathMayExistSync(nativeClaimPath);
    return { identityKey, sourcePath, claimPath, nativeClaimPath, retainedOnly };
  });
  const recorded = located.some((source) => source.retainedOnly)
    ? readRecordedLegacyClientCredentialImports(env)
    : {};
  const claimed = located.map(
    (source) =>
      source.retainedOnly &&
      isLegacyClientCredentialImportRecorded(recorded, `identity:${source.identityKey}`),
  );
  const canonical =
    doctorAuthorized || claimed.some(Boolean)
      ? located.map((source) => readCanonicalIdentity(env, source.identityKey))
      : undefined;
  const allReadable = canonical?.every((state) => state === "readable") === true;
  const sources = located.map((entry, index) => {
    const source = {
      identityKey: entry.identityKey,
      sourcePath: entry.sourcePath,
      claimPath: entry.claimPath,
      nativeClaimPath: entry.nativeClaimPath,
      consumed: claimed[index] === true && allReadable,
      hasLegacy: false,
      hasInvalidCanonical: doctorAuthorized && canonical?.[index] === "invalid",
    };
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
