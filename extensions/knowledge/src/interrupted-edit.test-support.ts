import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, vi } from "vitest";
import type { VaultAccess } from "./access.js";
import { SqliteIdentityStore } from "./identity-store.js";
import { PublicationFiles } from "./publication-files.js";
import { digest } from "./scan-primitives.js";
import { scopeKey } from "./storage-types.js";
import { KnowledgeStorage } from "./storage.js";
import { StoreRegistry } from "./store-registry.js";
import { draft, edit } from "./structured-write.test-support.js";
import { plainAccess } from "./test-support.js";

function provision(stateDir: string) {
  const registry = new StoreRegistry(path.join(stateDir, "knowledge"));
  try {
    const { bindings, stores } = registry.provision("agent:main");
    return { ...stores[bindings["agent:main"]!]!, writesEnabled: true };
  } finally {
    registry.close();
  }
}

export async function interruptedEdit({
  citation,
  claim,
  beforeEdit,
  stateDir,
  access = plainAccess(),
}: {
  citation?: "tracked" | "pending";
  claim?: Parameters<KnowledgeStorage["remember"]>[0];
  beforeEdit?: (writer: KnowledgeStorage, files: string) => Promise<void>;
  stateDir: string;
  access?: VaultAccess;
}) {
  const settings = provision(stateDir);
  const { root } = settings;
  const state = new SqliteIdentityStore(settings.statePath);
  const scope = scopeKey(access.scope);
  const writer = new KnowledgeStorage(settings, state);
  await writer.initialize(access);
  const input = draft();
  const source = "artifacts/source.txt";
  if (citation) {
    mkdirSync(path.join(root, scope, "artifacts"), { recursive: true });
    writeFileSync(path.join(root, scope, source), "Original");
  }
  const attachments = [{ path: source, sha256: digest("Original") }];
  const saved = await writer.save(citation ? { ...input, attachments } : input, access, "agent");
  if (citation === "pending") {
    // Keep the published descriptor while simulating a citation awaiting its Git checkpoint.
    const removed = state.withDatabase((db) =>
      db.prepare("DELETE FROM git_files WHERE scope=? AND path=?").run(scope, scope + "/" + source),
    );
    expect(Number(removed.changes)).toBe(1);
  }
  if (claim) {
    await writer.remember(claim, access, "agent");
  }
  await beforeEdit?.(writer, path.join(root, scope));
  const update = edit({ ...input, ...saved }, { body: "Revised after review.\n" });
  const interrupted = new KnowledgeStorage(settings, state, (stage) => {
    if (stage === "after-accept") {
      throw new Error("interrupted");
    }
  });
  const to = new PublicationFiles(root).identity();
  const from = to.replace(":", "1:");
  {
    using identity = vi.spyOn(PublicationFiles.prototype, "identity").mockReturnValue(from);
    await expect(interrupted.save(update, access, "agent")).rejects.toThrow("interrupted");
    expect(identity).toHaveBeenCalled();
  }
  const request = update.requestId;
  const owner = { stateDir, assertCurrent: access.assertCurrent };
  const review = { vault: settings.vaultId, scope, request, from, to };
  const file = path.join(root, scope, saved.path!);
  return {
    id: saved.id!,
    body: input.body,
    owner,
    review,
    root,
    access,
    file,
    writer,
    settings,
    state,
  };
}
