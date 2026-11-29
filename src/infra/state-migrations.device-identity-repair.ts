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

/**
 * Detect retired paths for an authorized importer; only Doctor may rotate invalid SQLite state.
 * Retained JSON whose import the receipt records is consumed, not pending, while its canonical
 * row reads valid and no claim file remains.
 */
export function detectLegacyDeviceIdentity(params: {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  doctorOnlyStateMigrations?: boolean;
}): LegacyDeviceIdentityDetection {
  const env = { ...(params.env ?? process.env), OPENCLAW_STATE_DIR: params.stateDir };
  const doctorAuthorized = params.doctorOnlyStateMigrations === true;
  let recorded: ReturnType<typeof readRecordedLegacyClientCredentialImports> | undefined;
  const sources = (
    [
      ["primary", "device.json"],
      ["node", "node-device.json"],
      ["shareExtension", "share-device.json"],
    ] as const
  ).map(([identityKey, filename]) => {
    const sourcePath = path.join(params.stateDir, "identity", filename);
    const claimPath = `${sourcePath}${DOCTOR_CLAIM_SUFFIX}`;
    const nativeClaimPath = `${sourcePath}${NATIVE_CLAIM_SUFFIX}`;
    const retainedOnly =
      pathMayExistSync(sourcePath) &&
      !pathMayExistSync(claimPath) &&
      !pathMayExistSync(nativeClaimPath);
    recorded ??= retainedOnly ? readRecordedLegacyClientCredentialImports(env) : undefined;
    const claimed =
      recorded !== undefined &&
      retainedOnly &&
      isLegacyClientCredentialImportRecorded(recorded, `identity:${identityKey}`);
    let canonicalReadable = false;
    let hasInvalidCanonical = false;
    if (doctorAuthorized || claimed) {
      try {
        // Planning must preserve WAL/SHM files as well as SQLite rows.
        withArtifactPreservingStateReads(() =>
          readStoredDeviceIdentityReadOnly({ env, identityKey }),
        );
        canonicalReadable = true;
      } catch (error) {
        hasInvalidCanonical = doctorAuthorized && error instanceof DeviceIdentityStorageError;
      }
    }
    const source = {
      identityKey,
      sourcePath,
      claimPath,
      nativeClaimPath,
      consumed: claimed && canonicalReadable,
      hasLegacy: false,
      hasInvalidCanonical,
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
