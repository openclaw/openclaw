import { compareOpenClawVersions } from "../config/version.js";
import { VERSION } from "../version.js";
import {
  parseRemoteModelCatalogWireBundle,
  type RemoteModelCatalogWireBundle,
} from "./remote-bundle.js";

export type RemoteCatalogPreparationInput = {
  kind: "download" | "stored";
  bytes: Uint8Array<ArrayBuffer>;
};

type RemoteCatalogCounts = { providers: number; models: number };

export type RemoteCatalogPreparationResult =
  | ({
      kind: "download";
      bundleJsonBytes: Uint8Array<ArrayBuffer>;
      minVersion: string | null;
    } & RemoteCatalogCounts & { generatedAt: number })
  | ({ kind: "stored" } & RemoteCatalogCounts & { generatedAt: number });

function bundleCounts(bundle: RemoteModelCatalogWireBundle): RemoteCatalogCounts {
  return {
    providers: Object.keys(bundle.providers).length,
    models:
      bundle.schemaVersion !== 1
        ? bundle.models.length
        : Object.values(bundle.providers).reduce(
            (total, provider) => total + provider.models.length,
            0,
          ),
  };
}

function assertCompatibleMinVersion(bundle: RemoteModelCatalogWireBundle): void {
  if (!bundle.minVersion) {
    return;
  }
  const comparison = compareOpenClawVersions(VERSION, bundle.minVersion);
  if (comparison === null) {
    throw new Error(`invalid remote catalog minVersion: ${bundle.minVersion}`);
  }
  if (comparison < 0) {
    throw new Error(
      `remote catalog requires OpenClaw ${bundle.minVersion} or newer (current ${VERSION})`,
    );
  }
}

export function prepareRemoteModelCatalog(
  input: RemoteCatalogPreparationInput,
): RemoteCatalogPreparationResult {
  const bundle = parseRemoteModelCatalogWireBundle(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.bytes)),
  );
  const counts = bundleCounts(bundle);
  if (input.kind === "stored") {
    return { kind: "stored", generatedAt: bundle.generatedAt, ...counts };
  }
  assertCompatibleMinVersion(bundle);
  return {
    kind: "download",
    bundleJsonBytes: new TextEncoder().encode(JSON.stringify(bundle)),
    generatedAt: bundle.generatedAt,
    minVersion: bundle.minVersion ?? null,
    ...counts,
  };
}
