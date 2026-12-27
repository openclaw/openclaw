import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import { readText } from "./files.js";
import type { ScanDirectories } from "./scan-primitives.js";
import { Manifest, checkpointKey } from "./store-manifest.js";
import { SampleVault, type ScanCache } from "./vault.js";

export type StoreConfig = Pick<OpenClawConfig, "timeouts"> & {
  root: string;
  statePath: string;
  vaultId: string;
  publicationId: string;
  writesEnabled: boolean;
  hubPercentile?: number;
};
export type IdentityStore = {
  lookup(key: string): Promise<Manifest | undefined>;
  registerIfAbsent(key: string, value: Manifest): Promise<boolean>;
};
const unavailable = () =>
  new Error("Knowledge store identity or storage is unavailable; recovery review is required.");

export class RealVault {
  private readonly scans = new Map<string, ScanCache>();
  constructor(
    readonly config: StoreConfig,
    private readonly identities: IdentityStore,
    private readonly observe?: (
      records: import("./model.js").LoadedRecord[],
      access: VaultAccess,
      evidence: import("./evidence-files.js").EvidenceInspector,
      manifest: Manifest,
      files: ScanCache["files"],
      directories: ScanDirectories | undefined,
    ) => void,
  ) {}
  scanCache(scopedPath: string): ScanCache {
    let cache = this.scans.get(scopedPath);
    if (!cache) {
      this.scans.set(scopedPath, (cache = {}));
    }
    return cache;
  }
  async identity() {
    try {
      const rootPath = await realpath(this.config.root),
        stat = await lstat(this.config.root);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw unavailable();
      }
      const value: unknown = JSON.parse(await readText(rootPath, "vault.json"));
      if (
        !Check(Manifest, value) ||
        value.vaultId !== this.config.vaultId ||
        (value.generation === 0 && value.publicationId !== this.config.publicationId)
      ) {
        throw unavailable();
      }
      return {
        manifest: {
          format: value.format,
          vaultId: value.vaultId,
          generation: value.generation,
          publicationId: value.publicationId,
        },
        rootPath,
        dev: stat.dev,
        ino: stat.ino,
      };
    } catch {
      throw unavailable();
    }
  }
  async run<T>(
    access: VaultAccess,
    operation: (vault: SampleVault) => Promise<T>,
    checked = false,
  ): Promise<T> {
    if (!checked) {
      access.assertCurrent();
    }
    const before = await this.identity(),
      key = checkpointKey(this.config.vaultId);
    let checkpoint = await this.identities.lookup(key);
    if (!checkpoint) {
      if (before.manifest.generation !== 0) {
        throw unavailable();
      }
      access.assertCurrent();
      await this.identities.registerIfAbsent(key, before.manifest);
      checkpoint = await this.identities.lookup(key);
    }
    if (JSON.stringify(checkpoint) !== JSON.stringify(before.manifest)) {
      throw unavailable();
    }
    const relative =
      access.scope.visibility === "private" ? "private" : `conversations/${access.scope.sessionId}`;
    const scopedPath = path.join(before.rootPath, relative);
    let missing = false,
      scopeStamp = "";
    const inspectScope = async () => {
      let current = before.rootPath;
      for (const part of relative.split("/")) {
        current = path.join(current, part);
        const info = await lstat(current);
        if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(current)) !== current) {
          throw unavailable();
        }
      }
      const info = await lstat(current);
      return `${info.dev}:${info.ino}`;
    };
    try {
      scopeStamp = await inspectScope();
    } catch (e) {
      if (
        // SAFETY: lstat, realpath and unavailable() throw Error objects; code is optional on ErrnoException.
        (e as NodeJS.ErrnoException).code === "ENOENT" &&
        access.scope.visibility === "conversation"
      ) {
        missing = true;
      } else {
        throw unavailable();
      }
    }
    const result = await operation(
      new SampleVault(
        scopedPath,
        access.scope,
        missing,
        this.observe
          ? (records, _, evidence, files, directories) =>
              this.observe!(records, access, evidence, before.manifest, files, directories)
          : undefined,
        this.scanCache(scopedPath),
        access.assertCurrent,
      ),
    );
    const after = await this.identity();
    if (
      JSON.stringify(after) !== JSON.stringify(before) ||
      (!missing && (await inspectScope()) !== scopeStamp) ||
      JSON.stringify(await this.identities.lookup(key)) !== JSON.stringify(checkpoint)
    ) {
      throw unavailable();
    }
    access.assertCurrent();
    return result;
  }
}
