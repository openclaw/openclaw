import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import type { ActiveRemoteModelCatalog } from "./remote-overlay.types.js";

const STARTUP_SNAPSHOT_KEY = "openclaw.remoteModelCatalogStartupSnapshot";

type CatalogIdentity = Pick<ActiveRemoteModelCatalog, "sourceUrl" | "revision">;
export type RemoteModelCatalogWorkerTransfer =
  | ActiveRemoteModelCatalog
  | (CatalogIdentity & { sharedBytes: SharedArrayBuffer });

type Publication = Partial<CatalogIdentity> & {
  bytes: Uint8Array<SharedArrayBuffer> | null;
  catalog?: ActiveRemoteModelCatalog | null;
};

function startupPublication() {
  // SAFETY: This module owns the key and only publishes the Publication shape below.
  return getEnvironmentData(STARTUP_SNAPSHOT_KEY) as Publication | undefined;
}

export function captureRemoteModelCatalogWorkerTransfer(
  catalog: ActiveRemoteModelCatalog | null,
): RemoteModelCatalogWorkerTransfer | null {
  if (!catalog) {
    return null;
  }
  const publication = startupPublication();
  return publication?.catalog === catalog && publication.bytes
    ? {
        sourceUrl: catalog.sourceUrl,
        revision: catalog.revision,
        sharedBytes: publication.bytes.buffer,
      }
    : catalog;
}

export function decodeRemoteModelCatalogWorkerBytes(
  bytes: SharedArrayBuffer,
): ActiveRemoteModelCatalog {
  // SAFETY: Only the publisher encodes these bytes, from its validated catalog.
  return JSON.parse(Buffer.from(bytes).toString("utf8")) as ActiveRemoteModelCatalog;
}

export function readRemoteModelCatalogStartupPublication(
  match?: CatalogIdentity,
): ActiveRemoteModelCatalog | null | undefined {
  const publication = startupPublication();
  if (
    !publication ||
    (match &&
      (publication.sourceUrl !== match.sourceUrl || publication.revision !== match.revision))
  ) {
    return undefined;
  }
  if (publication.catalog !== undefined) {
    return publication.catalog;
  }
  const catalog = publication.bytes
    ? decodeRemoteModelCatalogWorkerBytes(publication.bytes.buffer)
    : null;
  Object.defineProperty(publication, "catalog", { value: catalog });
  return catalog;
}

export function publishRemoteModelCatalogStartupPublication(
  catalog: ActiveRemoteModelCatalog | null,
): void {
  let bytes: Publication["bytes"] = null;
  if (catalog !== null) {
    const json = JSON.stringify(catalog);
    bytes = new Uint8Array(new SharedArrayBuffer(Buffer.byteLength(json)));
    new TextEncoder().encodeInto(json, bytes);
  }
  const publication = { bytes, sourceUrl: catalog?.sourceUrl, revision: catalog?.revision };
  Object.defineProperty(publication, "catalog", { value: catalog });
  setEnvironmentData(STARTUP_SNAPSHOT_KEY, publication);
}
