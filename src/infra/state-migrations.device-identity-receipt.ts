// The client-credential receipt decides whether retained identity and device-auth JSON is consumed.
import fs from "node:fs";
import { withArtifactPreservingStateReads } from "../state/openclaw-state-db-readonly.js";
import { resolveClientCredentialStorePath } from "./client-credential-paths.js";
import { readClientCredentialReceipt } from "./client-credential-readiness.js";
import type {
  ClientCredentialLegacyKey,
  ClientCredentialReceipt,
} from "./client-credential-receipt.js";
import { openClientCredentialCustody } from "./client-credential-store.js";

type LegacyImports = ClientCredentialReceipt["legacyImports"];

/** A recorded claim is consumed: the importers, startup preparation and detection never reimport it. */
export function isLegacyClientCredentialImportRecorded(
  legacyImports: LegacyImports,
  key: ClientCredentialLegacyKey,
): boolean {
  return legacyImports[key] !== undefined;
}

/**
 * Detection reads the receipt with the importers' reader. Inspection custody admits the
 * store through the readiness policy the importers assert before they honor a claim, under
 * a shared lock and without writing. Any failure returns no claims, so the import is planned
 * exactly as from file presence. Cost: one open of the small local credential store; no
 * agent database is opened.
 */
export function readRecordedLegacyClientCredentialImports(env: NodeJS.ProcessEnv): LegacyImports {
  try {
    // Custody recovers a rollback journal through a writer; that recovery belongs to the importer.
    if (fs.existsSync(`${resolveClientCredentialStorePath(env)}-journal`)) {
      return {};
    }
    return withArtifactPreservingStateReads(() => {
      using owner = openClientCredentialCustody(env, { inspect: true });
      return (
        owner?.transaction(
          () => readClientCredentialReceipt(owner.database)?.receipt.legacyImports,
        ) ?? {}
      );
    });
  } catch {
    return {};
  }
}
